import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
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

test("every preset checks the build and names a supported case", async () => {
  const { scripts } = JSON.parse(await readFile(join(import.meta.dirname, "..", "package.json"), "utf8"));
  const command = "node scripts/build-fingerprint.mjs --check && node --import tsx scripts/package-cutover.mjs ";
  const presets = Object.entries(scripts).filter(([name]) => name.startsWith("test:package:cutover:")).map(([name, script]) => {
    assert(script.startsWith(command));
    const { name: selected, baseline } = cutoverOptions(script.slice(command.length).split(" "));
    return [name.slice("test:package:cutover:".length), selected, baseline];
  });
  assert.deepEqual(presets, [["schema", "schema", undefined], ["hop:010", "hop", "0.1.0"], ["hop:011", "hop", "0.1.1"], ["return:011", "return", "0.1.1"], ["return:020", "return", "0.2.0"], ["repair:020", "repair", "0.2.0"], ["claims:020", "claims", "0.2.0"], ["modes:020", "modes", "0.2.0"], ["interruption:020", "interruption", "0.2.0"], ["provisional", "provisional", undefined]]);
});
