import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { reportableCoverage } from "./package-cutover-baselines.mjs";
import { checkInterruption, checkPartial, DESTINATION_REFUSED, pageSizes, proveInterruption, rehearsalMarker } from "./package-cutover-interruption.mjs";
import { expectedRegistry, transitionSteps } from "./package-cutover-manifest.mjs";
import { databaseContents } from "./package-cutover-return.mjs";
import { observe } from "./package-cutover-schema.mjs";
import { canonical } from "./package-cutover-upgrade.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const PAGE = 512, CHUNK = 65_536, LARGE = 300, SMALL = 150;
const uuid = number => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const ok = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const privately = { mode: 0o600 };

/**
 * Runs the case against a stand-in for the runtime, both packages and the two other files of the case. Instances, plans,
 * backups and leftovers are real files; the database is pages of one letter. Every step has a name, with its turn from the
 * second on, and `change[name]` runs after it with its answer and the files, and may replace the answer. `growth` is how
 * many pages one thread adds to a database of `pages`.
 */
async function run(t, change = {}, { pages = LARGE, growth = 20 } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-in-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, "instances", "cut-a"), instance = Object.freeze({ name: "cut-a", data: join(base, "data"), state: join(base, "state"), home: join(base, "home") });
  const database = join(instance.data, "state.sqlite3"), plan = join(`${database}.upgrade`, "plan.json"), scratch = `${database}.rehearsal`;
  const paths = { root, instance, database, plan, scratch, backups: [], threads: [] }, steps = [], turns = new Map();
  let count = pages, applied = null, trees = 0;

  const step = async (name, answer) => {
    const turn = (turns.get(name) ?? 0) + 1, label = turn === 1 ? name : `${name} ${turn}`;
    turns.set(name, turn);
    steps.push(label);
    return await change[label]?.(answer, paths) ?? answer;
  };
  const write = letter => writeFile(database, letter.repeat(count * PAGE), privately);
  const backUp = async directory => {
    const path = join(directory, `pre-upgrade-v49-${uuid(trees += 1)}`), bytes = await readFile(database);
    await mkdir(join(path, "attachments"), { recursive: true, mode: 0o700 });
    await writeFile(join(path, "state.sqlite3"), bytes, privately);
    await writeFile(join(path, "manifest.json"), JSON.stringify({ formatVersion: 1, database: { file: "state.sqlite3", size: bytes.length, sha256: sha256(bytes), schemaVersion: 49 }, attachments: [] }), privately);
    return path;
  };
  const inspect = async () => {
    if (applied) return { state: "current", nextStep: "none", schemaVersion: 64, target: 64, marker: "complete", appliedPlan: applied };
    const payload = { kind: "worktree-control/upgrade-plan", format: 2, base: sha256(await readFile(database)), source: 49, target: 64, steps: transitionSteps(49).map(each => ({ ...each })) }, planHash = sha256(canonical(payload));
    await mkdir(dirname(plan), { recursive: true, mode: 0o700 });
    await writeFile(plan, JSON.stringify({ payload, sha256: planHash }), privately);
    return { state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: 49, target: 64, marker: "absent", appliedPlan: null, preflight: payload.base, planHash, review: { rows: 1 } };
  };
  const apply = async (hash, directory) => {
    if ((await stat(directory)).isFile()) return { status: 1, stdout: "", stderr: `a warning of Node\n${DESTINATION_REFUSED}\n` };
    paths.backups.push(directory);
    if (applied) return ok({ state: "current", alreadyApplied: true, planHash: hash, receipt: null, backup: null, planRemoved: true, schemaVersion: 64 });
    assert.equal(JSON.parse(await readFile(plan, "utf8")).sha256, hash);
    const backup = await backUp(directory);
    await rm(scratch, { recursive: true });
    await rm(plan);
    applied = hash;
    await write("u");
    return ok({ state: "current", alreadyApplied: false, planHash: hash, receipt: "r", backup, planRemoved: true, schemaVersion: 64 });
  };
  const commands = {
    "0.2.0 identity bootstrap-owner": () => ok({ token: "owner" }),
    "0.2.0 identity create-knowledge-project": () => ok({ project: { id: "project" } }),
    "0.2.0 auth token generate": async () => { await write("r"); return ok({ token: "installation" }); },
    "0.2.0 identity recover-owner": () => ok({ token: "recovered", principalId: "owner" }),
    "0.2.0 identity grant-knowledge": () => ok({ grant: {} }),
    "0.2.0 knowledge create_thread": async args => {
      const input = JSON.parse(args[3]);
      paths.threads.push(Buffer.byteLength(args[3]));
      count += growth;
      await write("r");
      return ok({ value: { id: input.idempotencyKey }, replayed: false });
    },
    "candidate auth fence inspect": () => ok({ code: "security_fence_current", trusted: true, establishmentAllowed: false, schemaVersion: 49, nextStep: "upgrade inspect", preflight: "a".repeat(64) }),
    "candidate upgrade inspect": async () => ok(await inspect()),
    "candidate upgrade apply": args => apply(args[3], args[5]),
  };
  /** What a killed run leaves at each point. */
  const deaths = {
    async "backup-copy"(directory) {
      const partial = join(directory, `.pre-upgrade-v49-${uuid(trees += 1)}.partial-aB3dE6`);
      await mkdir(join(partial, "attachments"), { recursive: true, mode: 0o700 });
      await writeFile(join(partial, "state.sqlite3"), "", privately);
      await writeFile(join(partial, "state.sqlite3-journal"), "journal", privately);
      return { total: count, remaining: count - 200 };
    },
    async "rehearsal-copy"(directory) {
      const backup = await backUp(directory);
      await mkdir(scratch, { mode: 0o700 });
      await writeFile(join(scratch, "rehearsal.json"), rehearsalMarker(database), privately);
      await writeFile(join(scratch, "state.sqlite3"), (await readFile(join(backup, "state.sqlite3"))).subarray(0, CHUNK), privately);
      return { bytes: CHUNK };
    },
    async "rehearsal-transaction"(directory) {
      await backUp(directory);
      await writeFile(join(scratch, "state.sqlite3"), "w".repeat(count * PAGE), privately);
      for (const name of ["state.sqlite3-wal", "state.sqlite3-shm"]) await writeFile(join(scratch, name), "", privately);
      return {};
    },
  };
  const ctx = {
    root,
    async instance(name) { assert.equal(name, "cut-a"); for (const path of [instance.data, instance.state, instance.home]) await mkdir(path, { recursive: true, mode: 0o700 }); return instance; },
    async run(pkg, target, args) {
      assert.equal(target, instance);
      const flag = args.findIndex(arg => arg.startsWith("--")), name = [pkg, ...args.slice(0, flag < 0 ? undefined : flag)].join(" ");
      return step(name, await commands[name](args));
    },
    async serve(pkg, target, extra, action) { assert.deepEqual([pkg, target, extra], ["0.2.0", instance, []]); await step("serve", null); return action({}); },
    async files(target) {
      assert.equal(target, instance);
      const found = {};
      for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name);
        if (entry.isFile()) found[path.slice(base.length + 1)] = sha256(await readFile(path));
      }
      return found;
    },
    async read(target, query) {
      assert.equal(target, instance);
      if (query === databaseContents) return step("rows", { digest: sha256(await readFile(database)) });
      if (query === observe) return step("observe", { registry: expectedRegistry(applied ? 64 : 49), catalogue: [], marker: applied ? [{ singleton: 1, state: "complete", plan_hash: applied }] : null });
      assert.equal(query, pageSizes);
      return step("pages", query({ pragma: (name, options) => { assert.deepEqual(options, { simple: true }); return { page_count: count, page_size: PAGE }[name]; } }));
    },
    async interrupt(target, args, point) {
      assert.equal(target, instance);
      assert.deepEqual([args[0], args[1], args[2], args[4], args.length], ["upgrade", "apply", "--expect", "--backup-dir", 6]);
      assert.equal(args[3], JSON.parse(await readFile(plan, "utf8")).sha256);
      assert.deepEqual([dirname(args[5]), await readdir(args[5])], [root, []]);
      paths.backups.push(args[5]);
      return step(point, { ms: 5, point, ...await deaths[point](args[5]) });
    },
    async clone(from, name) {
      assert.equal(from, instance);
      const copy = { name, data: join(root, "instances", name, "data") };
      await cp(base, dirname(copy.data), { recursive: true });
      return step("clone", copy);
    },
  };
  const others = {
    async checkPartialRestores(passed, partial) { assert.equal(passed, ctx); assert.equal(dirname(partial), paths.backups[0]); await step("partial restores", null); },
    async checkMoved(passed, clone, planHash) {
      assert.equal(passed, ctx);
      assert.equal(clone.name, "cut-moved");
      assert.equal(planHash, JSON.parse(await readFile(plan, "utf8")).sha256);
      assert.equal((await stat(join(clone.data, "state.sqlite3.rehearsal", "state.sqlite3"))).size, CHUNK);
      await step("moved", null);
    },
    async checkRestart(passed) { assert.equal(passed, ctx); return step("restart", { afterReturnMs: 7 }); },
  };
  let value = null, message = null;
  try { value = await proveInterruption(ctx, others); }
  catch (error) { if (error?.code === "ERR_ASSERTION") throw error; ({ message } = error); assert.equal(safeFailure(error), message); }
  return { value, message, steps, paths };
}
/** The failure after one changed step. `last` is the step at which the case stopped. */
async function failure(t, label, edit, options) {
  const { message, steps } = await run(t, { [label]: edit }, options);
  assert.ok(steps.includes(label), label);
  return { message, last: steps.at(-1) };
}
const altered = fields => ({ status, stdout, stderr }) => ({ status, stdout: JSON.stringify({ ...JSON.parse(stdout), ...fields }), stderr });
const only = async directory => join(directory, (await readdir(directory))[0]);
const CANDIDATE = { inspect: "candidate upgrade inspect", apply: "candidate upgrade apply" };

test("only the released 0.2.0 is a baseline", async () => {
  for (const baseline of [undefined, null, "0.1.1", "0.2", "candidate"]) await assert.rejects(checkInterruption({}, baseline), { message: "archive: unsupported interruption baseline" });
});

test("one plan survives three deaths and is applied once", async t => {
  const { value, message, steps, paths } = await run(t);
  assert.equal(message, null);
  assert.deepEqual(steps.filter(each => !/^(?:rows|observe)/.test(each)), [
    "0.2.0 identity bootstrap-owner", "0.2.0 identity create-knowledge-project", "0.2.0 auth token generate", "serve", "pages",
    "candidate auth fence inspect", CANDIDATE.inspect, CANDIDATE.apply,
    "backup-copy", `${CANDIDATE.inspect} 2`, "partial restores",
    "rehearsal-copy", `${CANDIDATE.inspect} 3`, "clone", "moved",
    "rehearsal-transaction", `${CANDIDATE.inspect} 4`,
    `${CANDIDATE.apply} 2`, `${CANDIDATE.inspect} 5`, `${CANDIDATE.apply} 3`, "restart",
  ]);
  const { ms, ...fixed } = value;
  assert.deepEqual(fixed, {
    sourceSchema: 49, schema: 64, interrupted: { here: 3, beforeRestart: 1 }, pages: { total: LARGE, remaining: LARGE - 200 }, grown: false, copyBytes: CHUNK, backupBytes: LARGE * PAGE,
    refusals: { destination: 1, partialRestores: 2, moved: 2, changedBase: 1 }, inspectionsUnchanged: 3, samePlanApplied: true, repeatUnchanged: true, leftoverRemoved: true,
    backupTreesKept: 4, releasedRestarted: true,
  });
  assert.deepEqual(Object.keys(ms), ["inspect", "backupCopy", "rehearsalCopy", "rehearsalTransaction", "retry", "afterReturn"]);
  assert.ok(Object.values(ms).every(each => Number.isSafeInteger(each) && each >= 0));
  assert.deepEqual(reportableCoverage(value), value);
  assert.ok(JSON.stringify(value).length < 900);
  assert.equal(new Set(paths.backups).size, 5);
});

test("a small database grows through the release before the first inspection", async t => {
  const { value, message, steps, paths } = await run(t, {}, { pages: SMALL });
  assert.equal(message, null);
  assert.equal(value.grown, true);
  assert.deepEqual(value.pages, { total: SMALL + 8 * 20, remaining: SMALL + 8 * 20 - 200 });
  // The release accepts 64 KiB for the whole request, which wraps this input.
  assert.ok(paths.threads.length === 8 && paths.threads.every(bytes => bytes > 60_000 && bytes < 65_000));
  assert.ok(steps.indexOf("0.2.0 knowledge create_thread 8") < steps.indexOf("pages 2") && steps.indexOf("pages 2") < steps.indexOf("candidate auth fence inspect"));
  // 200 pages are one step, after which nothing is left to interrupt.
  assert.equal((await run(t, {}, { pages: 200 })).value.grown, true);
  assert.equal((await run(t, {}, { pages: 201 })).value.grown, false);
  assert.deepEqual(await failure(t, "pages 2", () => {}, { pages: SMALL, growth: 0 }), { message: "archive: released database is too small for an interrupted backup", last: "pages 2" });
});

test("the source must be an untouched release with a trusted fence", async t => {
  for (const [label, edit, message] of [
    ["observe", value => { value.registry.pop(); }, "release 0.2.0 registry differs from the frozen steps"],
    ["observe", value => { value.marker = []; }, "released database has an upgrade marker"],
    ["candidate auth fence inspect", altered({ trusted: false }), "released fence is not in its expected state"],
    [CANDIDATE.inspect, altered({ marker: "pending" }), "candidate proposed no upgrade"],
    [CANDIDATE.inspect, altered({ preflight: "b".repeat(64) }), "candidate plan has another base"],
    [CANDIDATE.inspect, (_, { database }) => writeFile(database, "changed"), "inspection changed the released installation"],
    [CANDIDATE.inspect, (_, { database }) => writeFile(`${database}.extra`, ""), "inspection changed the released installation"],
  ]) assert.deepEqual(await failure(t, label, edit), { message: `archive: ${message}`, last: label });
});

test("the refused destination has its exact answer and changes nothing", async t => {
  const body = JSON.parse(DESTINATION_REFUSED), answer = value => () => ({ status: 1, stdout: "", stderr: `${JSON.stringify(value)}\n` });
  for (const edit of [answer({ ...body, backupCategory: "io" }), answer({ ...body, state: "upgrade_needed" }), value => ({ ...value, status: 2 }), value => ({ ...value, stdout: "{}" })]) {
    assert.deepEqual(await failure(t, CANDIDATE.apply, edit), { message: "archive: candidate did not refuse the backup destination", last: CANDIDATE.apply });
  }
  assert.equal((await failure(t, CANDIDATE.apply, async (_, { root }) => {
    const [name] = (await readdir(root)).filter(each => each.startsWith("refused-"));
    await writeFile(join(root, name, "backup"), "x");
  })).message, "archive: refused upgrade changed the backup destination");
  assert.equal((await failure(t, CANDIDATE.apply, (_, { database }) => writeFile(database, "changed"))).message, "archive: interrupted upgrade changed the installation");
});

test("no death may change the release's files, rows or marker", async t => {
  for (const point of ["backup-copy", "rehearsal-copy", "rehearsal-transaction"]) {
    const message = async edit => (await failure(t, point, edit)).message;
    assert.equal(await message((_, { database }) => writeFile(database, "changed")), "archive: interrupted upgrade changed the installation");
    assert.equal(await message((_, { database }) => writeFile(`${database}-wal`, "frame")), "archive: interrupted upgrade changed the installation");
    assert.equal(await message((_, { plan }) => rm(plan)), "archive: interrupted upgrade changed the installation");
    assert.equal(await message(value => { value.point = "other"; }), "archive: interruption has no evidence of its point");
  }
  // The first look is the plan's, the second the refused destination's, and the next three follow the deaths.
  for (const turn of [3, 4, 5]) {
    assert.equal((await failure(t, `rows ${turn}`, value => { value.digest = "other"; })).message, "archive: interrupted upgrade changed the database");
    assert.equal((await failure(t, `observe ${turn}`, value => { value.marker = [{ singleton: 1, state: "pending", plan_hash: null }]; })).message, "archive: interrupted upgrade left an upgrade marker");
  }
});

test("each later inspection must give the whole first answer and touch nothing", async t => {
  for (const turn of [2, 3, 4]) {
    const label = `${CANDIDATE.inspect} ${turn}`;
    for (const fields of [{ planHash: "b".repeat(64) }, { preflight: "b".repeat(64) }, { review: { rows: 2 } }]) {
      assert.deepEqual(await failure(t, label, altered(fields)), { message: "archive: inspection after an interruption gave another plan", last: label });
    }
    assert.equal((await failure(t, label, (_, { plan }) => writeFile(plan, "{}"))).message, "archive: inspection after an interruption changed the files");
  }
  assert.equal((await failure(t, `${CANDIDATE.inspect} 3`, (_, { scratch }) => rm(join(scratch, "state.sqlite3")))).message, "archive: inspection after an interruption changed the files");
});

test("the interrupted backup has pages behind it and ahead of it, and is no backup", async t => {
  for (const fields of [{ remaining: 0 }, { remaining: LARGE }, { remaining: 0.5 }, { total: LARGE + 1 }, { total: undefined }]) {
    assert.equal((await failure(t, "backup-copy", value => { Object.assign(value, fields); })).message, "archive: interrupted backup was not under way");
  }
  const inTree = edit => async (_, { backups }) => edit(await only(backups[0]), backups[0]);
  for (const [edit, message] of [
    [tree => writeFile(join(tree, "manifest.json"), "{}"), "interrupted backup has a manifest"],
    [tree => writeFile(join(tree, "state.sqlite3-wal"), ""), "partial tree has other entries"],
    [tree => rm(join(tree, "state.sqlite3")), "partial tree has other entries"],
    [tree => writeFile(join(tree, "attachments", "x"), ""), "partial tree holds an attachment"],
    [tree => writeFile(join(tree, "state.sqlite3"), "x".repeat(LARGE * PAGE)), "interrupted backup holds a whole database"],
    [tree => chmod(tree, 0o755), "interrupted backup left no partial tree"],
    [tree => chmod(join(tree, "state.sqlite3"), 0o644), "interrupted backup left no partial tree"],
    [(_, directory) => mkdir(join(directory, `pre-upgrade-v49-${uuid(9)}`)), "interrupted backup left no partial tree"],
    [tree => rm(tree, { recursive: true }), "interrupted backup left no partial tree"],
  ]) assert.deepEqual(await failure(t, "backup-copy", inTree(edit)), { message: `archive: ${message}`, last: "observe 3" });
  assert.equal((await failure(t, "backup-copy", (_, { scratch }) => mkdir(scratch))).message, "archive: rehearsal directory is still there");
});

test("a partial tree may stand without a journal, and its path is the staging directory", async t => {
  const directory = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-pa-")));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const tree = join(directory, `.pre-upgrade-v49-${uuid(1)}.partial-abcdef`);
  await mkdir(join(tree, "attachments"), { recursive: true, mode: 0o700 });
  await writeFile(join(tree, "state.sqlite3"), "x", privately);
  assert.equal(await checkPartial(directory, { pages: { count: 201, bytes: PAGE } }), tree);
});

test("the short copy is private, marked and the start of a whole backup", async t => {
  const label = "rehearsal-copy";
  for (const [edit, message] of [
    [value => { value.bytes -= 1; }, "rehearsal left no short copy"],
    [async (_, { scratch }) => writeFile(join(scratch, "state.sqlite3"), "y".repeat(CHUNK)), "short copy is not the start of the backup"],
    // A full copy would show no interruption, whatever the evidence says.
    [async (value, { scratch, database }) => { await writeFile(join(scratch, "state.sqlite3"), await readFile(database)); value.bytes = LARGE * PAGE; }, "rehearsal left no short copy"],
    [(_, { scratch }) => writeFile(join(scratch, "state.sqlite3-wal"), "", privately), "rehearsal opened an unfinished copy"],
    [(_, { scratch }) => writeFile(join(scratch, "other"), "", privately), "rehearsal left other entries"],
    [(_, { scratch }) => mkdir(join(scratch, "other")), "rehearsal left another directory"],
    [(_, { scratch }) => rm(join(scratch, "rehearsal.json")), "rehearsal left other entries"],
    [(_, { scratch }) => writeFile(join(scratch, "rehearsal.json"), rehearsalMarker("/another/state.sqlite3")), "rehearsal marker names another installation"],
    [(_, { scratch }) => chmod(scratch, 0o755), "rehearsal left another directory"],
    [(_, { scratch }) => chmod(join(scratch, "state.sqlite3"), 0o644), "rehearsal left a file that is not private"],
    [async (_, { backups }) => rm(await only(backups[1]), { recursive: true }), "interrupted upgrade published no backup"],
    [async (_, { backups }) => writeFile(join(await only(backups[1]), "state.sqlite3"), "short"), "candidate pre-upgrade backup does not match its manifest"],
  ]) assert.deepEqual(await failure(t, label, edit), { message: `archive: ${message}`, last: "observe 4" });
});

test("the transaction's copy is complete and was opened", async t => {
  for (const [edit, message] of [
    [(_, { scratch }) => rm(join(scratch, "state.sqlite3-wal")), "rehearsal did not open its copy"],
    [(_, { scratch }) => writeFile(join(scratch, "state.sqlite3"), "w".repeat(CHUNK)), "rehearsal left no full copy"],
    [(_, { scratch }) => writeFile(join(scratch, "rehearsal.json"), "{}"), "rehearsal marker names another installation"],
    [async (_, { backups }) => rm(await only(backups[2]), { recursive: true }), "interrupted upgrade published no backup"],
  ]) assert.deepEqual(await failure(t, "rehearsal-transaction", edit), { message: `archive: ${message}`, last: "observe 5" });
});

test("the marker binds the database and its directory", () => {
  // The candidate's own text: this key order, and the digest of the three values as JSON.
  assert.equal(rehearsalMarker("/d/state.sqlite3"), `{"format":1,"purpose":"maintenance-rehearsal","binding":"${sha256('["worktree-control/maintenance-rehearsal/v1","/d/state.sqlite3","/d/state.sqlite3.rehearsal"]')}"}`);
});

test("the retry applies exactly the approved plan and removes the leftover", async t => {
  const label = `${CANDIDATE.apply} 2`;
  for (const fields of [{ planHash: "b".repeat(64) }, { alreadyApplied: true }, { planRemoved: false }, { schemaVersion: 49 }]) {
    assert.deepEqual(await failure(t, label, altered(fields)), { message: "archive: candidate did not apply the same plan", last: label });
  }
  assert.equal((await failure(t, label, () => ({ status: 1, stdout: "", stderr: "" }))).message, "archive: upgrade after the interruptions failed");
  // Also an empty directory is a leftover.
  assert.equal((await failure(t, label, (_, { scratch }) => mkdir(scratch))).message, "archive: rehearsal directory is still there");
  assert.equal((await failure(t, label, (_, { plan }) => writeFile(plan, "{}"))).message, "archive: applied upgrade left its plan or a rehearsal");
  assert.equal((await failure(t, `${CANDIDATE.inspect} 5`, altered({ appliedPlan: "b".repeat(64) }))).message, "archive: current database records another plan");
  assert.equal((await failure(t, "observe 6", value => { value.registry.pop(); })).message, "archive: upgraded 0.2.0 registry differs from the frozen steps");
  assert.equal((await failure(t, "observe 6", value => { value.marker[0].plan_hash = "b".repeat(64); })).message, "archive: upgrade marker records another plan");
});

test("the repeated apply changes nothing and takes no backup", async t => {
  const label = `${CANDIDATE.apply} 3`;
  for (const fields of [{ alreadyApplied: false }, { receipt: "r" }, { backup: "/b" }]) assert.equal((await failure(t, label, altered(fields))).message, "archive: candidate did not recognise the applied plan");
  assert.equal((await failure(t, label, (_, { backups }) => writeFile(join(backups.at(-1), "x"), ""))).message, "archive: repeated upgrade left a backup");
  assert.equal((await failure(t, label, (_, { database }) => writeFile(database, "changed"))).message, "archive: repeated upgrade changed the installation");
  assert.equal((await failure(t, "rows 7", value => { value.digest = "other"; })).message, "archive: repeated upgrade changed the database");
});

test("no later command may change, remove or add to an earlier backup tree", async t => {
  const message = "archive: an earlier backup tree changed";
  for (const [label, index] of [["rehearsal-copy", 0], ["rehearsal-transaction", 0], ["rehearsal-transaction", 1], [`${CANDIDATE.apply} 2`, 2], ["restart", 3]]) {
    assert.equal((await failure(t, label, async (_, { backups }) => { await writeFile(join(await only(backups[index]), "state.sqlite3"), "changed"); })).message, message);
  }
  assert.equal((await failure(t, "restart", async (_, { backups }) => { await rm(await only(backups[0]), { recursive: true }); })).message, message);
  assert.equal((await failure(t, "moved", async (_, { backups }) => { await writeFile(join(backups[1], "x"), ""); })).message, message);
});

test("a failure of another part of the case ends it, and the restart must report its time", async t => {
  for (const label of ["partial restores", "moved", "restart"]) {
    assert.deepEqual(await failure(t, label, () => { throw new Error("archive: refused elsewhere"); }), { message: "archive: refused elsewhere", last: label });
  }
  assert.equal((await failure(t, "restart", () => ({}))).message, "archive: released restart reported no result");
});
