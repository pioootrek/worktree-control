import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const Database = createRequire(import.meta.url)("better-sqlite3");
const DRIVER = resolve(import.meta.dirname, "..", "node_modules", "better-sqlite3");
const FIXTURE = new URL("./package-cutover-interruption-fixture.mjs", import.meta.url).href;
const FLAG = "--wtc-fixture-interruption=", HASH = "a".repeat(64), PROOF = "LC_WTC_CUTOVER_PROOF";
const only = { skip: process.platform !== "linux" };

/**
 * Stands in for the installed CLI: the candidate's file and driver calls around the three points, each after look-alikes
 * that must not count. It notes its steps in the instance's home and ends by itself when nothing stops it.
 */
const CLI = `
import { appendFileSync, closeSync, constants, mkdirSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";
import Database from "better-sqlite3";
const INSERT = "INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('authentication.upgrade_applied','local-cli',?,?)";
const args = process.argv.slice(2), option = name => args[args.indexOf(name) + 1];
const live = join(option("--data-dir"), "state.sqlite3"), scratch = live + ".rehearsal";
const note = step => appendFileSync("steps", step + "\\n");
process.stdout.write("ran");
note(JSON.stringify(args));
const source = new Database(live, { readonly: true, fileMustExist: true });
await source.backup(join(process.cwd(), "state.sqlite3"), { progress: () => 200 });
note("other copy");
const staging = join(option("--backup-dir"), ".pre-upgrade-v49-00000000-0000-4000-8000-000000000000.partial-Ab3xYz"), file = join(staging, "state.sqlite3");
mkdirSync(staging, { mode: 0o700 });
closeSync(openSync(file, "wx", 0o600));
await source.backup(file, { progress: () => { note("progress"); return 200; } });
note("backup");
mkdirSync(scratch, { mode: 0o700 });
const marker = openSync(join(scratch, "rehearsal.json"), "wx", 0o600);
writeSync(marker, "{}");
closeSync(marker);
note("marker");
const bytes = readFileSync(file), output = openSync(join(scratch, "state.sqlite3"), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
for (let at = 0; at < bytes.length;) at += writeSync(output, bytes, at, Math.min(65536, bytes.length - at));
closeSync(output);
note("private copy");
source.prepare(INSERT);
const copy = new Database(join(scratch, "state.sqlite3"), { fileMustExist: true });
copy.prepare(INSERT);
note("no transaction");
copy.exec("BEGIN IMMEDIATE");
copy.prepare(INSERT.replace("upgrade_applied", "another")).run("{}", "now");
note("another event");
copy.prepare(INSERT).run("{}", "now");
copy.exec("COMMIT");
note("finished");
`;

/** A private root with an installed stand-in, an instance whose database has content of `size` bytes, and the exact start. */
async function setup(t, point, size = 1024 * 1024) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-if-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const packageRoot = join(root, "packages", "candidate"), cli = join(packageRoot, "dist", "cli", "index.js"), base = join(root, "instances", "one");
  const [data, state, home] = ["data", "state", "home"].map(name => join(base, name));
  for (const path of [join(packageRoot, "dist", "cli"), join(packageRoot, "node_modules"), data, state, home]) await mkdir(path, { recursive: true, mode: 0o700 });
  // A link on purpose: the preload and the CLI share one driver only when both resolve it to its canonical path.
  await symlink(DRIVER, join(packageRoot, "node_modules", "better-sqlite3"));
  await writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "worktree-control", version: "0.2.0", type: "module" }));
  await writeFile(cli, CLI);
  const database = new Database(join(data, "state.sqlite3"));
  database.exec("CREATE TABLE controller_audit_events(event_type,actor,details_json,created_at); CREATE TABLE content(bytes)");
  database.prepare("INSERT INTO content VALUES(zeroblob(?))").run(size);
  const pages = database.pragma("page_count", { simple: true });
  database.close();
  const backups = await mkdtemp(join(root, "backup-"));
  return { root, packageRoot, base, data, state, home, backups, pages,
    start: { node: ["--import", FIXTURE], cli, args: [`${FLAG}${point}`, "upgrade", "apply", "--expect", HASH, "--backup-dir", backups, "--data-dir", data, "--state-dir", state],
      cwd: home, evidence: "pipe", env: { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", HOME: home, TMPDIR: home, [PROOF]: "00000000-0000-4000-8000-000000000000" } } };
}
/** The end of one start and all its output. A child that hangs ends by another signal than its own. */
function launch({ node, cli, args, cwd, env, evidence }) {
  return new Promise((accept, reject) => {
    const child = spawn(process.execPath, [...node, cli, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe", evidence], timeout: 30_000, killSignal: "SIGTERM" });
    const output = ["", "", "", ""];
    for (const at of [1, 2, 3]) child.stdio[at]?.setEncoding("utf8").on("data", text => { output[at] += text; });
    child.once("error", reject);
    child.once("close", (code, signal) => accept({ pid: child.pid, code, signal, stdout: output[1], stderr: output[2], evidence: output[3] }));
  });
}
const stepsOf = async ({ home }) => (await readFile(join(home, "steps"), "utf8")).trimEnd().split("\n");
/** The run died by its own signal at the point, after one exact line; the live database has its first bytes. */
async function interrupted(given, point, numbers) {
  const before = await readFile(join(given.data, "state.sqlite3")), ended = await launch(given.start);
  assert.deepEqual([ended.code, ended.signal, ended.stdout, ended.stderr], [null, "SIGKILL", "ran", ""]);
  assert.equal(ended.evidence, `${JSON.stringify({ pid: ended.pid, point, ...numbers })}\n`);
  assert.ok(before.equals(await readFile(join(given.data, "state.sqlite3"))));
  const [args, ...steps] = await stepsOf(given);
  assert.deepEqual(JSON.parse(args), given.start.args.slice(1));
  return steps;
}

test("a backup ends after its first copied pages, with the step size of the CLI", only, async t => {
  const given = await setup(t, "backup-copy");
  assert.ok(given.pages > 200);
  // The driver's own step is 100 pages. The first report, before any page, does not count.
  assert.deepEqual(await interrupted(given, "backup-copy", { total: given.pages, remaining: given.pages - 200 }), ["other copy", "progress", "progress"]);
  const [staging, ...others] = await readdir(given.backups);
  assert.deepEqual([others, await readdir(join(given.backups, staging)).then(names => names.includes("state.sqlite3"))], [[], true]);
  assert.deepEqual(await readdir(given.data), ["state.sqlite3"]);
});

test("a backup without a step between its first and last page fails and nothing follows it", only, async t => {
  const given = await setup(t, "backup-copy", 1024), ended = await launch(given.start);
  assert.ok(given.pages <= 200);
  assert.deepEqual([ended.code, ended.signal, ended.evidence], [1, null, ""]);
  assert.deepEqual((await stepsOf(given)).slice(1), ["other copy", "progress"]);
  assert.deepEqual(await readdir(given.data), ["state.sqlite3"]);
});

test("a private copy ends after its first write", only, async t => {
  const given = await setup(t, "rehearsal-copy");
  assert.equal((await interrupted(given, "rehearsal-copy", { bytes: 65536 })).at(-1), "marker");
  const scratch = join(given.data, "state.sqlite3.rehearsal");
  assert.deepEqual((await readdir(scratch)).sort(), ["rehearsal.json", "state.sqlite3"]);
  assert.equal((await stat(join(scratch, "state.sqlite3"))).size, 65536);
});

test("a rehearsal ends at its final audit row, in the transaction on the private copy only", only, async t => {
  const given = await setup(t, "rehearsal-transaction");
  assert.equal((await interrupted(given, "rehearsal-transaction", {})).at(-1), "another event");
  assert.ok((await stat(join(given.data, "state.sqlite3.rehearsal", "state.sqlite3"))).size > 65536);
});

const ANOTHER = { way: "was started another way", command: "has another command", instance: "is not in a private instance", backup: "has no fresh backup directory",
  environment: "has another environment", cli: "is not beside the installed CLI", evidence: "has no evidence descriptor" };
/** Every change of the exact start, by the refusal it must get. Indexes are those of `start.args`, whose first is the flag. */
const REFUSED = [
  ["a second preload", "way", ({ start }) => { start.node.push("--import", "data:text/javascript,"); }],
  ["another Node option", "way", ({ start }) => { start.node.unshift("--no-warnings"); }],
  ["no flag", "command", ({ start }) => { start.args.shift(); }],
  ["an unknown point", "command", ({ start }) => { start.args[0] = `${FLAG}witness`; }],
  ["a second flag", "command", ({ start }) => { start.args.unshift(start.args[0]); }],
  ["another command", "command", ({ start }) => { start.args[2] = "inspect"; }],
  ["another option", "command", ({ start }) => { start.args.push("--force"); }],
  ["another order", "command", ({ start }) => { start.args.push(...start.args.splice(3, 2)); }],
  ["a short hash", "command", ({ start }) => { start.args[4] = HASH.slice(1); }],
  ["a hash in capitals", "command", ({ start }) => { start.args[4] = HASH.toUpperCase(); }],
  ["a state directory elsewhere", "instance", ({ start, root }) => { start.args[10] = join(root, "state"); }],
  ["data outside an instance", "instance", ({ start, root }) => { start.args[8] = join(root, "data"); }],
  ["another working directory", "instance", ({ start, base }) => { start.cwd = base; }],
  ["an instance that others may read", "instance", ({ data }) => chmod(data, 0o755)],
  ["an instance behind a link", "instance", async ({ root, base }) => { await rename(base, join(root, "moved")); await symlink(join(root, "moved"), base); }],
  ["an instance without a database", "instance", ({ data }) => rm(join(data, "state.sqlite3"))],
  ["a used backup directory", "backup", ({ backups }) => writeFile(join(backups, "x"), "")],
  ["a backup directory that others may read", "backup", ({ backups }) => chmod(backups, 0o755)],
  ["a backup directory in the instance", "backup", async ({ start, home }) => { start.args[6] = await mkdtemp(join(home, "backup-")); }],
  ["a backup directory behind a link", "backup", async ({ start, root, backups }) => { start.args[6] = join(root, "backup-linked"); await symlink(backups, start.args[6]); }],
  ["no proof", "environment", ({ start }) => { delete start.env[PROOF]; }],
  ["a proof of another form", "environment", ({ start }) => { start.env[PROOF] = "proof"; }],
  ["another variable", "environment", ({ start }) => { start.env.WORKTREE_CONTROL_TOKEN = "synthetic"; }],
  ["another home", "environment", ({ start, root }) => { start.env.HOME = root; }],
  ["another package", "cli", ({ packageRoot }) => writeFile(join(packageRoot, "package.json"), JSON.stringify({ name: "another", type: "module" }))],
  ["a package without its driver", "cli", ({ packageRoot }) => rm(join(packageRoot, "node_modules", "better-sqlite3"))],
  ["a CLI behind a link", "cli", async ({ start, root, packageRoot }) => { await symlink(packageRoot, join(root, "linked")); start.cli = join(root, "linked", "dist", "cli", "index.js"); }],
  ["a CLI outside the private root", "cli", async ({ start }, t) => { start.cli = (await setup(t, "backup-copy")).start.cli; }],
  ["no evidence pipe", "evidence", ({ start }) => { start.evidence = "ignore"; }],
];
test("any other start is refused in fixed text before the CLI runs", only, async t => {
  for (const [name, reason, change] of REFUSED) {
    await t.test(name, async t => {
      const given = await setup(t, "rehearsal-copy");
      await change(given, t);
      const { code, signal, stdout, stderr, evidence } = await launch(given.start);
      assert.deepEqual({ code, signal, stdout, stderr, evidence }, { code: 1, signal: null, stdout: "", stderr: `archive: interruption fixture ${ANOTHER[reason]}\n`, evidence: "" });
      assert.deepEqual((await readdir(given.home)).filter(entry => !entry.startsWith("backup-")), []);
    });
  }
});
