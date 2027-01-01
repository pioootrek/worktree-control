import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, chmod, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { checkMoved, checkPartialRestores } from "./package-cutover-interruption-moved.mjs";
import { canonical } from "./package-cutover-upgrade.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const UUID = "00000000-0000-4000-8000-000000000000", PLAN = "a".repeat(64), PREFLIGHT = "b".repeat(64), SECRET = "synthetic-secret";
const ok = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const refusal = line => ({ status: 1, stdout: "", stderr: `(node) warning\n${line}\n` });

async function privateRoot(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-moved-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
/** The digests of every file below `base`, by relative path. */
async function digests(base, prefix = "") {
  const found = {};
  for (const each of await readdir(join(base, prefix), { withFileTypes: true })) {
    const path = prefix ? `${prefix}/${each.name}` : each.name;
    if (each.isDirectory()) Object.assign(found, await digests(base, path)); else found[path] = sha256(await readFile(join(base, path)));
  }
  return found;
}
/** Runs `action` and returns the fixed text it failed with, or null. */
async function failure(action) {
  try { assert.equal(await action(), undefined); return null; }
  catch (error) { assert.equal(safeFailure(error), error.message); assert.ok(!error.message.includes(SECRET)); return error.message; }
}

const PARTIAL = `.pre-upgrade-v49-${UUID}.partial-aB3xYz`;
const INVALID = { category: "conflict", status: 409, reason: "backup_invalid", retry: "none", effect: "not_started" };
/** Runs `checkPartialRestores` on a real unfinished tree. `change[pkg]` alters that package's answer or the files. */
async function partial(t, { change = {}, prepare = () => {}, path: pathOf = path => path } = {}) {
  const root = await privateRoot(t), path = join(root, "backup-abc123", PARTIAL), calls = [];
  await mkdir(join(path, "attachments"), { recursive: true, mode: 0o700 });
  await writeFile(join(path, "state.sqlite3"), "unfinished");
  await writeFile(join(path, "state.sqlite3-journal"), "sidecar");
  await prepare(path);
  const answers = {
    candidate: () => refusal(JSON.stringify({ error: INVALID })),
    "0.2.0": () => refusal(`ENOENT: no such file or directory, lstat '${path}/manifest.json'`),
  };
  const ctx = {
    root,
    async instance(name) { const base = join(root, "instances", name); await mkdir(join(base, "data"), { recursive: true }); return { name, base }; },
    async run(pkg, instance, args) { calls.push([pkg, instance.name, ...args]); const answer = answers[pkg](); return await change[pkg]?.({ answer, path, instance }) ?? answer; },
    files: instance => digests(instance.base),
  };
  return { message: await failure(() => checkPartialRestores(ctx, pathOf(path))), calls, path };
}

test("both packages refuse the unfinished backup, each with its own arguments on a new instance", async t => {
  const { message, calls, path } = await partial(t);
  assert.equal(message, null);
  assert.deepEqual(calls, [
    ["candidate", "partial-candidate", "backup", "restore", path, "--confirm", "replace-entire-installation"],
    ["0.2.0", "partial-020", "backup", "restore", path],
  ]);
});

test("only the exact refusal of each package counts", async t => {
  const usage = "Usage: backup create|restore <directory> [--idempotency-key key]";
  for (const [pkg, answer] of [
    ["candidate", ok({ state: "verified", backupId: null })], ["candidate", refusal(JSON.stringify({ error: { ...INVALID, reason: "backup_failed" } }))],
    ["0.2.0", { status: 0, stdout: "Backup restored.\n", stderr: "" }], ["0.2.0", refusal(usage)],
    ["0.2.0", refusal(`ENOENT: no such file or directory, lstat '/${SECRET}/manifest.json'`)],
  ]) assert.equal((await partial(t, { change: { [pkg]: () => answer } })).message, `archive: ${pkg} did not refuse the partial backup as expected`);
});

test("a file in the destination or any change of the tree, its sidecar or its directory fails", async t => {
  for (const pkg of ["candidate", "0.2.0"]) {
    const after = change => partial(t, { change: { [pkg]: change } });
    assert.equal((await after(({ instance }) => writeFile(join(instance.base, "data", "request.json"), SECRET))).message, `archive: ${pkg} left files after the refused restore`);
    for (const change of [({ path }) => appendFile(join(path, "state.sqlite3-journal"), "x"), ({ path }) => rm(join(path, "attachments"), { recursive: true }), ({ path }) => writeFile(join(dirname(path), SECRET), "")]) {
      assert.equal((await after(change)).message, `archive: ${pkg} changed the partial backup`);
    }
  }
});

test("a path that is no unfinished backup is refused before any command", async t => {
  const place = "archive: partial backup is not in a backup directory of the root", shape = "archive: partial backup is not an unfinished backup";
  for (const [options, expected] of [
    [{ path: dirname }, place], [{ path: path => join(dirname(dirname(path)), PARTIAL) }, place], [{ path: () => undefined }, place],
    [{ path: path => join(dirname(path), `pre-upgrade-v49-${UUID}`) }, place],
    [{ prepare: path => writeFile(join(path, "manifest.json"), "{}") }, shape], [{ prepare: path => rm(join(path, "state.sqlite3")) }, shape],
    [{ prepare: path => writeFile(join(dirname(path), SECRET), "") }, "archive: partial backup is not alone in its directory"],
  ]) {
    const { message, calls } = await partial(t, options);
    assert.equal(message, expected);
    assert.deepEqual(calls, []);
  }
});

const FENCED = { code: "upgrade_wrong_state", error: "upgrade_wrong_state: The database is not in the state this command needs. Next step: auth fence resume.", nextStep: "auth fence resume", state: "fenced" };
const storage = backup => ({
  code: "upgrade_rehearsal_failed",
  error: "upgrade_rehearsal_failed: The upgrade stopped at its rehearsal on a private copy of the pre-upgrade backup; the database, its security witness, credentials and plan are unchanged, and the backup was kept. The details name the cause. Next step: upgrade inspect.",
  nextStep: "upgrade inspect", state: "upgrade_needed",
  details: { findings: [
    { table: "rehearsal", id: "storage", problem: "The private directory beside the database whose name ends in .rehearsal is not private to this user, holds something unexpected or carries no proof that a rehearsal of this database made it. Nothing in it was removed. Inspect it and move it away, then try again." },
    { table: "backup", id: backup, problem: "the validated backup of this run, which was kept" },
  ], count: 2, truncated: false },
});
const STEPS = ["fenced apply", "fence inspect", "fence resume", "upgrade inspect", "pending apply"];

/**
 * Runs `checkMoved` on a real instance directory against a stand-in candidate. `change[step]` is given the answer and the
 * paths: it may alter files and return another answer, or fields for the JSON of this one.
 */
async function moved(t, { change = {}, prepare = () => {}, planHash = PLAN } = {}) {
  const root = await privateRoot(t), base = join(root, "instances", "cut-moved"), data = join(base, "data"), scratch = join(data, "state.sqlite3.rehearsal");
  await mkdir(scratch, { recursive: true, mode: 0o700 });
  await writeFile(join(data, "state.sqlite3"), "49");
  await writeFile(join(scratch, "rehearsal.json"), JSON.stringify({ format: 1, purpose: "maintenance-rehearsal", binding: "c".repeat(64) }), { mode: 0o600 });
  await writeFile(join(scratch, "state.sqlite3"), "short copy", { mode: 0o600 });
  await prepare(scratch);
  const calls = [];
  let applies = 0, planned = null;
  const answers = {
    "fenced apply": args => { assert.deepEqual(args.slice(0, 5), ["upgrade", "apply", "--expect", PLAN, "--backup-dir"]); return refusal(JSON.stringify(FENCED)); },
    "fence inspect": () => ok({ code: "security_fence_recovery_required", trusted: false, establishmentAllowed: false, schemaVersion: 49, preflight: PREFLIGHT, nextStep: "auth fence resume" }),
    "fence resume": async args => {
      assert.deepEqual(args.slice(3), ["--expect", PREFLIGHT, "--mode", "token"]);
      await writeFile(join(data, "state.sqlite3"), "64");
      return ok({ code: "security_fence_current", trusted: true, establishmentAllowed: false, changed: true, quarantined: true, schemaVersion: 64, nextStep: "upgrade inspect" });
    },
    "upgrade inspect": async () => {
      const payload = { kind: "worktree-control/upgrade-plan", format: 2, source: 64, target: 64, steps: [] };
      planned = sha256(canonical(payload));
      await mkdir(join(data, "state.sqlite3.upgrade"), { mode: 0o700 });
      await writeFile(join(data, "state.sqlite3.upgrade", "plan.json"), JSON.stringify({ payload, sha256: planned }), { mode: 0o600 });
      return ok({ state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: 64, target: 64, marker: "pending", appliedPlan: null, planHash: planned });
    },
    "pending apply": async args => {
      assert.deepEqual(args.slice(0, 5), ["upgrade", "apply", "--expect", planned, "--backup-dir"]);
      const name = `pre-upgrade-v64-${UUID}`, path = join(args[5], name), bytes = "database 64";
      await mkdir(path, { mode: 0o700 });
      await writeFile(join(path, "state.sqlite3"), bytes);
      await writeFile(join(path, "manifest.json"), JSON.stringify({ formatVersion: 1, database: { file: "state.sqlite3", size: bytes.length, sha256: sha256(bytes), schemaVersion: 64 } }));
      return refusal(JSON.stringify(storage(name)));
    },
  };
  const clone = { name: "cut-moved", data };
  const ctx = {
    root,
    async run(pkg, instance, args) {
      assert.deepEqual([pkg, instance], ["candidate", clone]);
      const step = args[1] === "apply" ? applies++ ? "pending apply" : "fenced apply" : args[0] === "auth" ? args.slice(1, 3).join(" ") : args.slice(0, 2).join(" ");
      calls.push(step);
      const answer = await answers[step](args), altered = await change[step]?.({ answer, data, scratch, directory: args[5] });
      if (!altered) return answer;
      return "status" in altered ? altered : { ...answer, stdout: JSON.stringify({ ...JSON.parse(answer.stdout), ...altered }) };
    },
    files: () => digests(base),
  };
  return { message: await failure(() => checkMoved(ctx, clone, planHash)), calls, root, scratch };
}

test("the moved installation refuses the old plan, resumes and then refuses the foreign leftover with its backup kept", async t => {
  const { message, calls, root, scratch } = await moved(t);
  assert.equal(message, null);
  assert.deepEqual(calls, STEPS);
  assert.deepEqual((await readdir(scratch)).sort(), ["rehearsal.json", "state.sqlite3"]);
  const backups = await Promise.all((await readdir(root)).filter(name => name.startsWith("backup-")).map(name => readdir(join(root, name))));
  assert.deepEqual(backups.flat(), [`pre-upgrade-v64-${UUID}`]);
});

test("a leftover that could be refused for another reason is not accepted as the source", async t => {
  const marker = text => scratch => writeFile(join(scratch, "rehearsal.json"), text);
  for (const prepare of [
    scratch => chmod(scratch, 0o750), scratch => chmod(join(scratch, "state.sqlite3"), 0o640), scratch => writeFile(join(scratch, SECRET), ""), scratch => rm(join(scratch, "state.sqlite3")),
    scratch => rm(scratch, { recursive: true }), marker("{"), marker("null"), marker(JSON.stringify({ purpose: "maintenance-rehearsal", format: 1, binding: "c".repeat(64) })), marker(" ".repeat(513)),
  ]) {
    const { message, calls } = await moved(t, { prepare });
    assert.equal(message, "archive: moved rehearsal leftover is not a complete private one");
    assert.deepEqual(calls, []);
  }
  assert.equal((await moved(t, { planHash: SECRET })).message, "archive: moved case names no plan");
});

test("each step must give its exact answer before the next one runs", async t => {
  const unfenced = "moved installation did not refuse the plan as fenced", fence = "moved fence is not in its expected state", resume = "moved fence was not resumed";
  const upgrade = "moved installation has no pending upgrade of its own", foreign = "moved apply did not refuse the foreign rehearsal leftover";
  const body = alter => ({ answer }) => refusal(JSON.stringify(alter(JSON.parse(answer.stderr.trimEnd().split("\n").at(-1)))));
  const finding = alter => body(each => ({ ...each, details: { ...each.details, findings: alter(each.details.findings) } }));
  for (const [step, change, expected] of [
    ["fenced apply", () => ok({ state: "current" }), unfenced], ["fenced apply", body(each => ({ ...each, state: "pre_fence" })), unfenced], ["fenced apply", ({ answer }) => ({ ...answer, status: 2 }), unfenced],
    ["fence inspect", () => ({ trusted: true }), fence], ["fence inspect", () => ({ preflight: SECRET }), fence], ["fence inspect", ({ answer }) => ({ ...answer, status: 1 }), "moved fence inspection failed"],
    ["fence resume", () => ({ quarantined: false }), resume], ["fence resume", () => ({ schemaVersion: 49 }), resume],
    ["upgrade inspect", () => ({ marker: "complete" }), upgrade], ["upgrade inspect", () => ({ planHash: PLAN }), upgrade], ["upgrade inspect", () => ({ planHash: "d".repeat(64) }), "candidate plan file is another plan"],
    ["pending apply", ({ answer }) => ({ ...answer, stdout: SECRET }), foreign], ["pending apply", body(each => ({ ...each, committed: true })), foreign],
    ["pending apply", finding(([first, second]) => [{ ...first, id: "io" }, second]), foreign], ["pending apply", finding(([first, second]) => [first, { ...second, id: `pre-upgrade-v64-${PLAN}` }]), foreign],
    ["pending apply", finding(([first]) => [first]), foreign],
  ]) {
    const { message, calls } = await moved(t, { change: { [step]: change } });
    assert.equal(message, `archive: ${expected}`);
    assert.equal(calls.at(-1), step);
  }
});

test("a refused apply or an inspection that changes a file fails, and the leftover stays through every step", async t => {
  const leftover = ({ scratch }) => appendFile(join(scratch, "state.sqlite3"), "x"), removed = ({ scratch }) => rm(scratch, { recursive: true }), other = ({ data }) => writeFile(join(data, SECRET), "");
  for (const [step, changes, expected] of [
    ["fenced apply", [leftover, removed, other], "fenced apply changed the moved installation"],
    ["fence inspect", [leftover, removed, other], "moved fence inspection changed the installation"],
    ["fence resume", [leftover, removed], "moved fence resume changed the rehearsal leftover"],
    ["upgrade inspect", [leftover, removed], "moved upgrade inspection changed the rehearsal leftover"],
    ["pending apply", [leftover, removed, other], "refused rehearsal changed the moved installation"],
    ["pending apply", [({ scratch }) => chmod(scratch, 0o755)], "moved rehearsal leftover is not a complete private one"],
  ]) {
    // No answer of its own: the step's stays.
    for (const change of changes) assert.equal((await moved(t, { change: { [step]: async context => { await change(context); } } })).message, `archive: ${expected}`);
  }
});

test("only the pending apply leaves a backup, which is the one valid backup of schema 64", async t => {
  const only = "moved apply did not keep exactly one backup", path = directory => join(directory, `pre-upgrade-v64-${UUID}`);
  for (const [step, change, expected] of [
    ["fenced apply", directory => mkdir(join(directory, PARTIAL)), "fenced apply left a backup"],
    ["pending apply", directory => rm(path(directory), { recursive: true }), only],
    ["pending apply", directory => mkdir(join(directory, PARTIAL)), only],
    ["pending apply", directory => appendFile(join(path(directory), "state.sqlite3"), "x"), "candidate pre-upgrade backup does not match its manifest"],
    ["pending apply", directory => chmod(path(directory), 0o755), "candidate pre-upgrade backup is not in its directory"],
  ]) assert.equal((await moved(t, { change: { [step]: async ({ directory }) => { await change(directory); } } })).message, `archive: ${expected}`);

  // A backup with another name is refused even when the candidate names it.
  const renamed = async ({ directory }) => {
    const name = `pre-upgrade-v49-${UUID}`;
    await rename(path(directory), join(directory, name));
    return refusal(JSON.stringify(storage(name)));
  };
  assert.equal((await moved(t, { change: { "pending apply": renamed } })).message, "archive: candidate pre-upgrade backup is not in its directory");
});
