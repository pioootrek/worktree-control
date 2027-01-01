import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PROCESS_CLEANUP_UNCONFIRMED, safeFailure } from "./package-archive-baselines.mjs";
import { checkOrdinaryRefusals, checkOrdinaryStarts } from "./package-cutover-ordinary.mjs";

/** A failure with exactly this text, which the report may carry as it is. */
const refused = message => error => { assert.equal(error.message, `archive: ${message}`); assert.equal(safeFailure(error), error.message); return true; };

const ADDRESS = "http://127.0.0.1:4321", SECRET = "/private/wsi_secret";
const BODY = {
  code: "upgrade_required",
  error: "upgrade_required: This database requires an explicit offline upgrade before ordinary access. Next step: upgrade inspect.",
  nextStep: "upgrade inspect",
  state: "upgrade_needed",
};
const REFUSAL = { status: 1, stdout: "", stderr: `a warning\n${JSON.stringify(BODY)}\n` };
const STATUS = { status: 0, stdout: JSON.stringify({ mode: "token", activeMode: null, configuredMode: "token", token: null }, null, 2), stderr: "" };
const REFUSED = [["start", "candidate start"], ["status", "authentication status"], ["describe", "session description"]];

/**
 * A stand-in for the runtime on real files with a clock of its own. Every step has a name, with its turn from the second
 * on, and a cost in milliseconds. `change[name]` runs in the step with its answer and the paths and may replace the answer.
 */
async function fixture(t, { answers, costs = {}, change = {} }) {
  const base = await realpath(await mkdtemp(join(tmpdir(), "wtc-ordinary-")));
  t.after(() => rm(base, { recursive: true, force: true }));
  const instance = Object.freeze({ name: "ordinary", data: join(base, "data"), state: join(base, "state"), home: join(base, "home") });
  const paths = { base, database: join(instance.data, "state.sqlite3"), plan: join(instance.data, "state.sqlite3.upgrade"),
    owner: join(instance.data, "state.sqlite3.owner.lock"), controller: join(instance.state, "controller.lock") };
  for (const path of [instance.data, instance.state, instance.home]) await mkdir(path, { mode: 0o700 });
  await writeFile(paths.database, "database");
  const steps = [], turns = new Map();
  let now = 1_000;
  const mocked = t.mock.method(performance, "now", () => now);
  const spend = milliseconds => { now += milliseconds; };
  const step = async (name, answer) => {
    const turn = (turns.get(name) ?? 0) + 1, label = turn === 1 ? name : `${name} ${turn}`;
    turns.set(name, turn);
    steps.push(label);
    spend(costs[label] ?? 1);
    const changed = await change[label]?.(answer, paths);
    return changed === undefined ? answer : changed;
  };
  const ctx = {
    // Like the runtime's digests, without the locks.
    files: async (...args) => {
      assert.deepEqual(args, [instance]);
      spend(10_000);
      const found = {};
      for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name);
        if (entry.isFile() && path !== paths.owner && path !== paths.controller) found[path.slice(base.length + 1)] = await readFile(path, "utf8");
      }
      await change.files?.(found);
      return found;
    },
    refuseCandidateStart: async (...args) => { assert.deepEqual(args, [instance]); return step("start", answers.start); },
    run: async (pkg, target, args, ...rest) => {
      assert.deepEqual([pkg, target, rest], ["candidate", instance, []]);
      const name = { "auth status": "status", "session describe": "describe" }[args.join(" ")];
      assert.ok(name);
      return step(name, answers[name]);
    },
    serve: async (pkg, target, extra, action, ...rest) => {
      assert.deepEqual([pkg, target, extra, rest], ["candidate", instance, [], []]);
      if (await step("serve", true)) await action(Object.freeze({ port: 4321, url: ADDRESS }));
      await step("stop", null);
    },
  };
  return { ctx, instance, paths, steps, spend, done: () => mocked.mock.restore() };
}

/** Runs one check and returns its value or failure, with the steps that it took. */
async function outcomeOf(made, action) {
  try { return { value: await action(), steps: made.steps }; } catch (error) { return { error, steps: made.steps }; } finally { made.done(); }
}
async function refusals(t, { change, costs, prepare } = {}) {
  const made = await fixture(t, { answers: { start: REFUSAL, status: REFUSAL, describe: REFUSAL }, change, costs });
  await prepare?.(made.paths);
  return outcomeOf(made, () => checkOrdinaryRefusals(made.ctx, made.instance));
}
async function starts(t, { change, costs, mode = "token", onReady } = {}) {
  const made = await fixture(t, { answers: { status: STATUS }, change, costs }), urls = [];
  const inspect = onReady === undefined ? async url => { urls.push(url); made.spend(5_000); } : onReady;
  return { ...await outcomeOf(made, () => checkOrdinaryStarts(made.ctx, made.instance, mode, inspect)), urls };
}
function failed({ error, value }, message) {
  assert.equal(value, undefined);
  refused(message)(error);
}

test("the start is refused first, then both commands, and only the calls are timed", async t => {
  const { value, error, steps } = await refusals(t, { costs: { start: 1200.4, status: 900.6, describe: 850 } });
  assert.equal(error, undefined);
  assert.deepEqual(value, { refusedStart: 1200, refusedStatus: 901, refusedDescribe: 850 });
  assert.deepEqual(steps, ["start", "status", "describe"]);
});

test("a plan, either lock or an unreadable lock before the entry stops it before any launch", async t => {
  const held = "installation holds an ownership lock before its ordinary entry";
  for (const [prepare, message] of [
    [async ({ plan }) => { await mkdir(plan); await writeFile(join(plan, "plan.json"), "{}"); }, "installation has an upgrade plan before its ordinary entry"],
    [({ owner }) => writeFile(owner, "lock"), held],
    [({ controller }) => writeFile(controller, "lock"), held],
    [async ({ base }) => { await rm(join(base, "state"), { recursive: true }); await writeFile(join(base, "state"), ""); }, "ownership lock is unreadable"],
  ]) {
    const result = await refusals(t, { prepare });
    failed(result, message);
    assert.deepEqual(result.steps, []);
  }
});

test("each entry must be refused with exactly the one answer", async t => {
  for (const [index, [name, subject]] of REFUSED.entries()) {
    for (const [answer, message] of [
      [{ ...REFUSAL, status: 0 }, `${subject} was not refused`],
      [{ ...REFUSAL, status: 2 }, `${subject} was not refused`],
      [{ ...REFUSAL, stdout: "\n" }, `${subject} was not refused`],
      [{ status: 1, stdout: "" }, `${subject} was not refused`],
      [null, `${subject} was not refused`],
      [{ ...REFUSAL, stderr: "" }, `refused ${subject} returned no JSON`],
      [{ ...REFUSAL, stderr: `${SECRET}\n` }, `refused ${subject} returned no JSON`],
      // The refusal must be the last line, not any line.
      [{ ...REFUSAL, stderr: `${REFUSAL.stderr}${SECRET}\n` }, `refused ${subject} returned no JSON`],
      [{ ...REFUSAL, stderr: "null" }, `${subject} was refused differently`],
      ...[{ code: "upgrade_invalid_input" }, { error: SECRET }, { nextStep: "upgrade apply" }, { state: "fenced" }, { committed: true }, { state: undefined }]
        .map(other => [{ ...REFUSAL, stderr: JSON.stringify({ ...BODY, ...other }) }, `${subject} was refused differently`]),
    ]) {
      const result = await refusals(t, { change: { [name]: () => answer } });
      failed(result, message);
      assert.deepEqual(result.steps, REFUSED.slice(0, index + 1).map(([each]) => each));
    }
  }
});

test("a refusal that changes a file or leaves a lock stops before the next entry", async t => {
  for (const [index, [name, subject]] of REFUSED.entries()) {
    const changed = `refused ${subject} changed the installation`, left = `refused ${subject} left an ownership lock`;
    for (const [effect, message] of [
      [({ database }) => writeFile(database, "other"), changed],
      [({ database }) => rm(database), changed],
      [({ base }) => writeFile(join(base, "state", "service-access.json"), "{}"), changed],
      [({ owner }) => writeFile(owner, "lock"), left],
      [({ controller }) => writeFile(controller, "lock"), left],
    ]) {
      const result = await refusals(t, { change: { [name]: (_, paths) => effect(paths) } });
      failed(result, message);
      assert.deepEqual(result.steps, REFUSED.slice(0, index + 1).map(([each]) => each));
    }
  }
});

test("an unexpected error becomes fixed text, and the runtime's own failures stay as they are", async t => {
  const thrown = error => () => { throw error; };
  for (const [name, subject] of REFUSED) {
    for (const error of [new Error(`spawn ${SECRET}`), new Error(`archive: ${SECRET}`), SECRET, undefined]) failed(await refusals(t, { change: { [name]: thrown(error) } }), `${subject} gave no answer`);
    for (const message of ["installed CLI timed out", PROCESS_CLEANUP_UNCONFIRMED.slice("archive: ".length)]) failed(await refusals(t, { change: { [name]: thrown(new Error(`archive: ${message}`)) } }), message);
  }
  failed(await refusals(t, { change: { files: thrown(new Error(SECRET)) } }), "installation files are unreadable");

  for (const [name, message] of [["serve", "first candidate start failed"], ["stop", "first candidate start failed"], ["status", "current authentication status gave no answer"],
    ["serve 2", "second candidate start failed"], ["stop 2", "second candidate start failed"]]) {
    failed(await starts(t, { change: { [name]: thrown(new Error(SECRET)) } }), message);
    failed(await starts(t, { change: { [name]: thrown(new Error(PROCESS_CLEANUP_UNCONFIRMED)) } }), PROCESS_CLEANUP_UNCONFIRMED.slice("archive: ".length));
  }
});

test("both starts are timed until readiness, without the session check and the stop", async t => {
  const { value, error, steps, urls } = await starts(t, { costs: { serve: 1500.4, stop: 700, status: 800.6, "serve 2": 1300, "stop 2": 600 } });
  assert.equal(error, undefined);
  assert.deepEqual(value, { candidateReady: 1500, currentStatus: 801, candidateRestart: 1300 });
  assert.deepEqual(steps, ["serve", "stop", "status", "serve 2", "stop 2"]);
  assert.deepEqual(urls, [ADDRESS]);
});

test("a failed session check ends the case with its own fixed text or a fixed one", async t => {
  for (const [thrown, message] of [["archive: open session was not served to its caller", "open session was not served to its caller"], [`fetch ${SECRET}`, "first candidate start failed"]]) {
    // Rejects later, so a check that is not awaited would pass.
    const result = await starts(t, { onReady: () => new Promise((_, reject) => { setImmediate(() => reject(new Error(thrown))); }) });
    failed(result, message);
    assert.deepEqual(result.steps, ["serve"]);
  }
});

test("a start without readiness and a status of another kind or mode are refused", async t => {
  const status = answer => ({ status: () => ({ ...STATUS, ...answer }) });
  for (const [change, message, steps] of [
    [{ serve: () => false }, "first candidate start was never ready", ["serve", "stop"]],
    [{ "serve 2": () => false }, "second candidate start was never ready", ["serve", "stop", "status", "serve 2", "stop 2"]],
    [status({ status: 1 }), "current authentication status was not admitted", ["serve", "stop", "status"]],
    [{ status: () => null }, "current authentication status was not admitted", ["serve", "stop", "status"]],
    [status({ stdout: SECRET }), "current authentication status returned no JSON", ["serve", "stop", "status"]],
    ...["null", "{}", JSON.stringify({ mode: "token" }), JSON.stringify({ mode: "token", configuredMode: "open" })]
      .map(stdout => [status({ stdout }), "current authentication status has another mode", ["serve", "stop", "status"]]),
  ]) {
    const result = await starts(t, { change });
    failed(result, message);
    assert.deepEqual(result.steps, steps);
  }
});

test("a lock that a start or the status leaves stops the case", async t => {
  for (const [name, message, steps] of [
    ["stop", "first candidate start left an ownership lock", ["serve", "stop"]],
    ["status", "current authentication status left an ownership lock", ["serve", "stop", "status"]],
    ["stop 2", "second candidate start left an ownership lock", ["serve", "stop", "status", "serve 2", "stop 2"]],
  ]) for (const lock of ["owner", "controller"]) {
    const result = await starts(t, { change: { [name]: (_, paths) => writeFile(paths[lock], "lock") } });
    failed(result, message);
    assert.deepEqual(result.steps, steps);
  }
});

test("a missing mode or readiness check is refused before any start", async t => {
  for (const unusable of [{ mode: "" }, { mode: null }, { onReady: null }]) {
    const result = await starts(t, unusable);
    failed(result, "ordinary start check needs a mode and a readiness check");
    assert.deepEqual(result.steps, []);
  }
});
