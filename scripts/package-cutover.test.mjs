import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { cutoverOptions } from "./package-cutover-baselines.mjs";

const entry = join(import.meta.dirname, "package-cutover.mjs");

/** Refused arguments end the entry before it creates a directory, loads a case or starts npm. */
test("refused arguments end in one failed report without the argument", async t => {
  const root = await mkdtemp(join(tmpdir(), "wtc-cut-entry-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  for (const [args, error] of [
    [[], "archive: unsupported cutover case"],
    [["--case", "/private/path"], "archive: unsupported cutover case"],
    [["--case", "hop"], "archive: unsupported baseline for this cutover case"],
    [["--case", "interruption"], "archive: unsupported baseline for this cutover case"],
    [["--case", "provider"], "archive: unsupported baseline for this cutover case"],
    [["--case", "provider", "--baseline", "0.1.1"], "archive: unsupported baseline for this cutover case"],
    [["--case", "provider", "--baseline", "0.2.0", "--community", "/private/path", "--community-sha256", "a".repeat(64)], "archive: this cutover case takes only the built checkout"],
    [["--case", "provisional", "--baseline", "0.2.0"], "archive: unsupported baseline for this cutover case"],
    [["--case", "provisional", "--provisional", "/private/path"], "archive: invalid arguments"],
    [["--case", "schema", "--token", "private-value"], "archive: invalid arguments"],
    [["--case", "schema", "--community", "/private/path"], "archive: a supplied candidate needs its path and its sha256"],
  ]) {
    const { status, stdout, stderr } = spawnSync(process.execPath, [entry, ...args], { cwd: root, env: { TMPDIR: root }, encoding: "utf8", timeout: 30_000 });
    assert.equal(status, 1);
    assert.equal(stderr, "");
    assert.deepEqual(JSON.parse(stdout), { result: "failed", case: null, baseline: null, releases: [], candidate: null, steps: [], cleanup: "clean", error });
  }
  assert.deepEqual(await readdir(root), []);
});

test("every preset checks the build and names a supported case, and only the provider preset builds the provider", async () => {
  const { scripts } = JSON.parse(await readFile(join(import.meta.dirname, "..", "package.json"), "utf8"));
  const fingerprint = "node scripts/build-fingerprint.mjs --check && ", provider = "node scripts/package-provider.mjs && ", command = "node --import tsx scripts/package-cutover.mjs ";
  const presets = Object.entries(scripts).filter(([name]) => name.startsWith("test:package:cutover:")).map(([name, script]) => {
    const [before, args, ...rest] = script.split(command);
    assert.deepEqual(rest, []);
    const { name: selected, baseline, providers } = cutoverOptions(args.split(" "));
    assert.equal(before, providers ? fingerprint + provider : fingerprint);
    return [name.slice("test:package:cutover:".length), selected, baseline];
  });
  assert.deepEqual(presets, [["schema", "schema", undefined], ["hop:010", "hop", "0.1.0"], ["hop:011", "hop", "0.1.1"], ["return:011", "return", "0.1.1"], ["return:020", "return", "0.2.0"], ["repair:020", "repair", "0.2.0"], ["claims:020", "claims", "0.2.0"], ["modes:020", "modes", "0.2.0"], ["interruption:020", "interruption", "0.2.0"], ["provider:020", "provider", "0.2.0"], ["provisional", "provisional", undefined]]);
});

const RELEASED = "1".repeat(64), CANDIDATE = "2".repeat(64), ENTRIES = { releasedEntry: "/private/released.js", candidateEntry: "/private/candidate.js" };
/**
 * An unmodified copy of the entry in a synthetic checkout. The modules for the case, the runtime and the providers beside
 * it are synthetic, the others pass on the real ones, and its `npm` only writes small files. Nothing is downloaded and no
 * package runs. `line` is the report as written. `events` is the order in which the entry reached each of them. `verify` is
 * the body of the synthetic `verifyProviders`. Without `trusted` the synthetic release meets its real pinned digests.
 */
async function wired(t, args, { verify = "", trusted = true } = {}) {
  const root = await mkdtemp(join(tmpdir(), "wtc-cut-wire-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const bin = join(root, "bin"), scripts = join(root, "scripts"), temporary = join(root, "tmp"), log = join(root, "events");
  for (const each of [bin, scripts, temporary]) await mkdir(each);
  await writeFile(log, "");
  const { version } = JSON.parse(await readFile(join(import.meta.dirname, "..", "package.json"), "utf8"));
  // Without a module type, because the `npm` below is CommonJS and has no extension.
  await writeFile(join(root, "package.json"), JSON.stringify({ version }));
  await copyFile(entry, join(scripts, "package-cutover.mjs"));
  await writeFile(join(bin, "npm"), `#!${process.execPath}
const { appendFileSync, mkdirSync, writeFileSync } = require("node:fs"), { basename, join } = require("node:path");
const [command, ...args] = process.argv.slice(2), after = name => args[args.indexOf(name) + 1];
const event = text => appendFileSync(${JSON.stringify(log)}, text + "\\n");
if (command === "pack") {
  const release = args[0].startsWith("--") ? null : args[0];
  event("pack " + (release ?? "checkout"));
  writeFileSync(join(after("--pack-destination"), "worktree-control-" + (release ? release.split("@")[1] : ${JSON.stringify(version)}) + ".tgz"), "synthetic " + (release ?? "checkout"));
} else {
  const installed = join(after("--prefix"), "lib", "node_modules", "worktree-control");
  event("install " + basename(after("--prefix")));
  mkdirSync(join(installed, "dist", "cli"), { recursive: true });
  writeFileSync(join(installed, "dist", "cli", "index.js"), "");
  writeFileSync(join(installed, "package.json"), JSON.stringify({ name: "worktree-control", version: "0.2.0" }));
}
`, { mode: 0o700 });
  const event = `import { appendFileSync } from "node:fs";\nconst event = text => appendFileSync(${JSON.stringify(log)}, text + "\\n");\n`;
  const checked = name => `${event}export async function ${name}(ctx, baseline, entries) { event("case " + JSON.stringify([ctx.packages, baseline, entries ?? null])); return { checks: 1 }; }\n`;
  const real = name => `export * from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, name)).href)};\n`;
  const modules = {
    "package-cutover-baselines.mjs": real("package-cutover-baselines.mjs"),
    "package-install.mjs": real("package-install.mjs"),
    // The module's own export takes precedence over the one it passes on.
    "package-archive-baselines.mjs": real("package-archive-baselines.mjs") + (trusted ? "export const verifyRelease = () => {};\n" : ""),
    "package-cutover-provider.mjs": checked("checkProvider"),
    "package-cutover-modes.mjs": checked("checkModes"),
    "package-cutover-runtime.mjs": "export const withInstalledRuntime = ({ packages }, action) => action({ packages: Object.keys(packages).sort() });\n",
    "package-cutover-provider-artifacts.mjs": `${event}import { readdirSync, statSync } from "node:fs";
export async function verifyProviders({ root, env, bounded }) {
  event("verify providers " + JSON.stringify([readdirSync(root).length, statSync(root).mode & 0o777]));
  ${verify}
  await bounded(process.execPath, ["-e", ""], { cwd: root, env });
  return { releasedSha256: ${JSON.stringify(RELEASED)}, candidateSha256: ${JSON.stringify(CANDIDATE)}, install: async () => { event("install providers"); return ${JSON.stringify(ENTRIES)}; } };
}
`,
  };
  for (const [name, source] of Object.entries(modules)) await writeFile(join(scripts, name), source);
  const { status, stdout, stderr } = spawnSync(process.execPath, [join(scripts, "package-cutover.mjs"), ...args], { cwd: root, env: { PATH: bin, TMPDIR: temporary }, encoding: "utf8", timeout: 30_000 });
  for (const text of [stdout, stderr]) assert(!text.includes("/private/") && !text.includes(root));
  const report = JSON.parse(stdout);
  assert.equal(report.cleanup, "clean");
  assert.deepEqual(await readdir(temporary), []);
  return { status, line: stdout, report, steps: report.steps.map(({ name }) => name), events: (await readFile(log, "utf8")).trim().split("\n") };
}
const PROVIDER = ["--case", "provider", "--baseline", "0.2.0"], VERIFIED = "verify providers [0,448]";

test("the provider case verifies every artifact before it installs one, and gets both entries", async t => {
  const { status, line, report, steps, events } = await wired(t, PROVIDER);
  assert.equal(report.error, undefined);
  assert.equal(status, 0);
  assert.equal(report.result, "passed");
  assert.deepEqual(events, ["pack checkout", VERIFIED, "pack worktree-control@0.2.0", "install candidate", "install 0.2.0", "install providers",
    `case ${JSON.stringify([["0.2.0", "candidate"], "0.2.0", ENTRIES])}`]);
  assert.deepEqual(steps, ["case-load", "candidate-artifact", "provider-artifacts", "release-artifact-0.2.0", "install-candidate", "install-0.2.0", "install-providers", "case-provider"]);
  assert.deepEqual(report.providers, { released: RELEASED, candidate: CANDIDATE });
  assert.equal(report.candidate.source, "checkout");
  assert.deepEqual(report.coverage, { checks: 1 });
  assert.match(line, /^[^\n]+\n$/);
  assert(line.length < 2_000);
});

test("a refused provider ends the case before any download or install", async t => {
  for (const [verify, error] of [
    [`throw new Error("archive: synthetic provider refusal");`, "archive: synthetic provider refusal"],
    [`throw new Error("archive: /private/path");`, "archive: unexpected failure"],
    [`return { releasedSha256: "/private/path", candidateSha256: ${JSON.stringify(CANDIDATE)}, install: () => event("install providers") };`, "archive: provider artifacts have no two distinct digests"],
  ]) {
    const { status, report, steps, events } = await wired(t, PROVIDER, { verify });
    assert.equal(status, 1);
    assert.equal(report.result, "failed");
    assert.equal(report.error, error);
    assert.equal("providers" in report, false);
    assert.deepEqual(events, ["pack checkout", VERIFIED]);
    assert.equal(steps.at(-1), "provider-artifacts");
  }
});

test("a release with other bytes ends the provider case before any install", async t => {
  const { status, report, events } = await wired(t, PROVIDER, { trusted: false });
  assert.equal(status, 1);
  assert.equal(report.error, "archive: released package does not match its pinned digests");
  assert.equal("providers" in report, false);
  assert.deepEqual(events, ["pack checkout", VERIFIED, "pack worktree-control@0.2.0"]);
});

test("another case neither verifies nor installs a provider", async t => {
  const { status, report, steps, events } = await wired(t, ["--case", "modes", "--baseline", "0.2.0"]);
  assert.equal(report.error, undefined);
  assert.equal(status, 0);
  assert.equal("providers" in report, false);
  assert.deepEqual(events, ["pack checkout", "pack worktree-control@0.2.0", "install candidate", "install 0.2.0", `case ${JSON.stringify([["0.2.0", "candidate"], "0.2.0", null])}`]);
  assert(!steps.some(name => name.includes("provider")));
});
