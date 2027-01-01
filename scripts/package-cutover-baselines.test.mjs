import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ARCHIVE_BASELINES, safeFailure, verifyRelease } from "./package-archive-baselines.mjs";
import { CUTOVER_RELEASES, cutoverOptions, installedVersion, isReleased, reportableCoverage, runPackageCommand, verifyCutoverCandidate } from "./package-cutover-baselines.mjs";

const versions = options => options.releases.map(({ version }) => version);
const refusal = message => error => { assert.equal(error.message, `archive: ${message}`); assert.equal(safeFailure(error), error.message); return true; };
async function directory(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-in-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("the three published releases are pinned with their schema", () => {
  assert.deepEqual(Object.entries(CUTOVER_RELEASES).map(([version, release]) => [version, release.version, release.name, release.schema]),
    [["0.1.0", "0.1.0", "worktree-control", 28], ["0.1.1", "0.1.1", "worktree-control", 28], ["0.2.0", "0.2.0", "worktree-control", 49]]);
  for (const version of ["0.1.1", "0.2.0"]) assert.equal(CUTOVER_RELEASES[version], ARCHIVE_BASELINES[version]);
  assert.equal(new Set(Object.values(CUTOVER_RELEASES).map(({ sha256 }) => sha256)).size, 3);
  for (const release of Object.values(CUTOVER_RELEASES)) {
    assert(Object.isFrozen(release));
    assert.match(release.sha256, /^[a-f0-9]{64}$/);
    assert.equal(Buffer.from(release.integrity.slice("sha512-".length), "base64").length, 64);
    assert.throws(() => verifyRelease(Buffer.alloc(release.bytes), release), refusal("released package does not match its pinned digests"));
  }
});

test("a case installs only the releases it needs", () => {
  const plan = (...args) => { const options = cutoverOptions(args); return [options.name, options.baseline, versions(options)]; };
  assert.deepEqual(plan("--case", "schema"), ["schema", undefined, ["0.1.0", "0.1.1", "0.2.0"]]);
  for (const baseline of ["0.1.0", "0.1.1"]) assert.deepEqual(plan("--case", "hop", "--baseline", baseline), ["hop", baseline, [baseline, "0.2.0"]]);
  for (const baseline of ["0.1.1", "0.2.0"]) assert.deepEqual(plan("--case", "return", "--baseline", baseline), ["return", baseline, [baseline]]);
  assert.deepEqual(plan("--case", "repair", "--baseline", "0.2.0"), ["repair", "0.2.0", ["0.2.0"]]);
});

test("other cases, baselines and arguments are refused without repeating them", () => {
  for (const args of [[], ["--case", "toString"], ["--case", "restore"], ["--case", ""]]) assert.throws(() => cutoverOptions(args), refusal("unsupported cutover case"));
  for (const args of [["schema", "--baseline", "0.2.0"], ["hop"], ["hop", "--baseline", "0.2.0"], ["return"], ["return", "--baseline", "0.1.0"], ["return", "--baseline", "candidate"], ["repair"], ["repair", "--baseline", "0.1.0"], ["repair", "--baseline", "0.1.1"], ["repair", "--baseline", "candidate"]]) {
    assert.throws(() => cutoverOptions(["--case", ...args]), refusal("unsupported baseline for this cutover case"));
  }
  for (const args of [["--case"], ["--case", "schema", "/private/path"], ["--case", "schema", "--secret", "value"]]) assert.throws(() => cutoverOptions(args), refusal("invalid arguments"));
});

test("a supplied candidate needs its path and its digest", () => {
  const sha256 = "a".repeat(64), supplied = cutoverOptions(["--case", "schema", "--community", "candidate.tgz", "--community-sha256", sha256]);
  assert.equal(supplied.supplied, resolve("candidate.tgz"));
  assert.equal(supplied.expected, sha256);
  assert.equal(cutoverOptions(["--case", "schema"]).supplied, undefined);
  for (const args of [["--community", "candidate.tgz"], ["--community-sha256", sha256], ["--community", "", "--community-sha256", sha256], ["--community", "candidate.tgz", "--community-sha256", "A".repeat(64)]]) {
    assert.throws(() => cutoverOptions(["--case", "schema", ...args]), refusal("a supplied candidate needs its path and its sha256"));
  }
});

test("a candidate matches its stated digest and is no release", () => {
  for (const { sha256 } of Object.values(CUTOVER_RELEASES)) assert.equal(isReleased(sha256), true);
  assert.equal(isReleased("0".repeat(64)), false);
  const bytes = Buffer.from("synthetic candidate"), sha256 = createHash("sha256").update(bytes).digest("hex");
  assert.equal(verifyCutoverCandidate(bytes), sha256);
  assert.equal(verifyCutoverCandidate(bytes, sha256), sha256);
  assert.throws(() => verifyCutoverCandidate(bytes, "0".repeat(64)), refusal("candidate package does not match its stated digest"));
});

test("the installed package is a real directory of the expected version", async t => {
  const root = await directory(t), installed = join(root, "installed"), cli = join(installed, "dist", "cli", "index.js");
  const manifest = value => writeFile(join(installed, "package.json"), typeof value === "string" ? value : JSON.stringify(value));
  await assert.rejects(installedVersion(installed), refusal("installed package is unreadable"));
  await mkdir(join(installed, "dist", "cli"), { recursive: true });
  await manifest({ name: "worktree-control", version: "0.2.0" });
  await assert.rejects(installedVersion(installed), refusal("installed package is unreadable"));
  await writeFile(cli, "");
  assert.equal(await installedVersion(installed), "0.2.0");
  assert.equal(await installedVersion(installed, "0.2.0"), "0.2.0");
  await assert.rejects(installedVersion(installed, "0.1.0"), refusal("installed release has another version"));
  for (const value of [null, { name: "other", version: "0.2.0" }, { name: "worktree-control" }, { name: "worktree-control", version: "0.2.0 /private/path" }]) {
    await manifest(value);
    await assert.rejects(installedVersion(installed), refusal("installed package has another name or version form"));
  }
  await manifest("private text");
  await assert.rejects(installedVersion(installed), refusal("installed package is unreadable"));
  await manifest({ name: "worktree-control", version: "0.2.0" });
  await symlink(installed, join(root, "link"));
  await assert.rejects(installedVersion(join(root, "link")), refusal("installed package is outside its prefix"));
  await rename(cli, join(root, "elsewhere.js"));
  await symlink(join(root, "elsewhere.js"), cli);
  await assert.rejects(installedVersion(installed), refusal("installed package is outside its prefix"));
});

test("only counters, booleans and package IDs reach the report", () => {
  const coverage = { schema: { "0.2.0": { objects: 12, ms: 1.5, trusted: true, missing: null } }, packages: ["0.1.0", "candidate"] };
  const copy = reportableCoverage(coverage);
  assert.deepEqual(copy, coverage);
  assert.notEqual(copy.schema, coverage.schema);
  const cyclic = {}; cyclic.self = cyclic;
  for (const value of [undefined, null, {}, [], 1, "candidate", cyclic, { text: "secret" }, { path: "/private/path" }, { "/private/path": 1 }, { "two words": 1 }, { ["x".repeat(65)]: 1 },
    { value: undefined }, { value: Number.NaN }, { value: 1n }, { value: new Map() }, { value: new Date(0) }, { value: () => 1 }, { values: Array(2_000).fill(1) }]) {
    assert.throws(() => reportableCoverage(value), refusal("case coverage is not reportable"));
  }
});

const node = (root, script, options = {}) => runPackageCommand(process.execPath, ["-e", script], { cwd: root, env: {}, signal: new AbortController().signal, ...options });
/** Whether the process has ended. A zombie of another parent still exists, so an absent one is awaited for a while. */
async function ended(pid) {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    try { process.kill(pid, 0); } catch (error) { if (error.code === "ESRCH") return true; throw error; }
    await new Promise(accept => setTimeout(accept, 50));
  }
  return false;
}

test("a package command reports its end in fixed words", async t => {
  const root = await directory(t);
  await node(root, "");
  await assert.rejects(node(root, "console.error('/private/path'); process.exit(3)"), refusal("package command failed"));
  await assert.rejects(runPackageCommand(join(root, "absent"), [], { cwd: root, env: {}, signal: new AbortController().signal }), refusal("package command failed"));
  await assert.rejects(node(root, "setInterval(() => {}, 1000)", { timeout: 200 }), refusal("package command timed out"));
});

test("an interrupted package command ends, and none starts after the interruption", async t => {
  const root = await directory(t), interruption = new AbortController();
  const running = node(root, "require('node:fs').writeFileSync('pid', String(process.pid)); setInterval(() => {}, 1000)", { signal: interruption.signal });
  const refused = assert.rejects(running, refusal("interrupted"));
  let pid = 0;
  for (let attempt = 0; !pid && attempt < 200; attempt += 1) {
    pid = Number(await readFile(join(root, "pid"), "utf8").catch(() => "0"));
    if (!pid) await new Promise(accept => setTimeout(accept, 50));
  }
  interruption.abort();
  await refused;
  assert(pid > 0);
  assert.equal(await ended(pid), true);
  await assert.rejects(node(root, "require('node:fs').writeFileSync('late', '')", { signal: interruption.signal }), refusal("interrupted"));
  await assert.rejects(readFile(join(root, "late")), { code: "ENOENT" });
});

test("a descendant that a package command leaves behind ends with it", async t => {
  const root = await directory(t);
  await node(root, `const child = require("node:child_process").spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    require("node:fs").writeFileSync("pid", String(child.pid)); process.exit(0)`);
  assert.equal(await ended(Number(await readFile(join(root, "pid"), "utf8"))), true);
});
