import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { reportableCoverage } from "./package-cutover-baselines.mjs";
import { expectedRegistry, REQUIRED_INDEXES, transitionSteps } from "./package-cutover-manifest.mjs";
import { checkProvisional, proveProvisional } from "./package-cutover-provisional.mjs";
import { databaseContents } from "./package-cutover-return.mjs";
import { observe } from "./package-cutover-schema.mjs";
import { canonical } from "./package-cutover-upgrade.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const UUID = "00000000-0000-4000-8000-000000000000";
const OLD_STEP_50 = "d720c5eef040ff328401426cc18fefb560a6be7460cc355a789f169d5d07315c";
const STALE = '{"code":"upgrade_step_mismatch","error":"upgrade_step_mismatch: The plan\'s schema steps differ from this release\'s. Next step: upgrade inspect.","nextStep":"upgrade inspect"}';
const old = steps => steps.map(step => step.version === 50 ? { ...step, checksum: OLD_STEP_50 } : step);
/** The rows each build records from 49 on, and the whole registry of its schema 64. */
const STEPS = { provisional: old(transitionSteps(49)), candidate: transitionSteps(49) };
const REGISTRIES = { released: expectedRegistry(49), provisional: old(expectedRegistry(64)), candidate: expectedRegistry(64) };
const CATALOGUE = REQUIRED_INDEXES.map(({ name, sql, unique }) => ({ type: "index", name, tbl_name: "t", sql: sql ?? `CREATE ${unique ? "UNIQUE " : ""}INDEX ${name} ON t(id)` }));
const ok = answer => ({ status: 0, stdout: JSON.stringify(answer), stderr: "" });
const readOr = async (path, missing) => { try { return await readFile(path, "utf8"); } catch { return missing; } };

/**
 * Runs the case against stand-ins for the runtime, the three installed packages and the two matrices. Plan files and
 * backup trees are real files. `change(event, value, context)` may alter one answer, or return another in its place;
 * an event is `<instance> <package> <command>`, `<instance> observe`, or the name of a matrix.
 */
async function run(t, change = () => {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-pr-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const states = new Map(), events = [];
  const answered = async (event, value, context = {}) => { events.push(event); return await change(event, value, context) ?? value; };
  const planOf = instance => join(instance.data, "state.sqlite3.upgrade", "plan.json");

  async function instance(name) {
    const created = Object.freeze({ name, data: join(root, "instances", name, "data") });
    await mkdir(created.data, { recursive: true, mode: 0o700 });
    states.set(created, { history: null, plan: null, writes: 0 });
    return created;
  }
  async function write(target, state, history, plan) {
    Object.assign(state, { history, plan, writes: state.writes + 1 });
    await writeFile(join(target.data, "state.sqlite3"), history);
  }
  async function backup(directory, schemaVersion) {
    const path = join(directory, `pre-upgrade-v49-${UUID}`), bytes = "released database";
    await mkdir(path, { mode: 0o700 });
    await writeFile(join(path, "state.sqlite3"), bytes);
    await writeFile(join(path, "manifest.json"), JSON.stringify({ formatVersion: 1, database: { file: "state.sqlite3", size: bytes.length, sha256: sha256(bytes), schemaVersion }, attachments: [] }));
    return path;
  }
  async function execute(pkg, target, args) {
    const state = states.get(target), flag = args.findIndex(arg => arg.startsWith("--")), command = args.slice(0, flag < 0 ? undefined : flag).join(" ");
    const value = name => args[args.indexOf(name) + 1];
    if (command === "identity bootstrap-owner") return [command, { token: "synthetic" }];
    if (command === "identity create-knowledge-project") return [command, {}];
    if (command === "auth token generate") {
      await write(target, state, pkg === "0.2.0" ? "released" : pkg, null);
      return [command, { token: "synthetic" }];
    }
    if (command === "auth fence inspect") return [command, { code: "security_fence_current", trusted: true, establishmentAllowed: false, schemaVersion: 49, nextStep: "upgrade inspect" }];
    if (command === "upgrade inspect") {
      if (state.history !== "released") return ["confirmation", { state: "current", nextStep: "none", schemaVersion: 64, target: 64, marker: "complete", appliedPlan: state.plan }];
      const payload = { kind: "worktree-control/upgrade-plan", format: 2, source: 49, target: 64, steps: STEPS[pkg] }, planHash = sha256(canonical(payload));
      await mkdir(dirname(planOf(target)), { recursive: true, mode: 0o700 });
      await writeFile(planOf(target), JSON.stringify({ payload, sha256: planHash }));
      return [command, { state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: 49, target: 64, marker: "absent", appliedPlan: null, planHash }];
    }
    assert.equal(command, "upgrade apply");
    const { payload, sha256: planHash } = JSON.parse(await readFile(planOf(target), "utf8"));
    assert.equal(value("--expect"), planHash);
    // As the packages do: another release's steps are refused before the backup.
    if (canonical(payload.steps) !== canonical(STEPS[pkg])) return ["stale apply", { status: 1, stdout: "", stderr: `a warning of Node\n${STALE}\n` }];
    const path = await backup(value("--backup-dir"), 49);
    await rm(planOf(target));
    await write(target, state, pkg, planHash);
    return [command, { state: "current", alreadyApplied: false, planHash, backup: path, planRemoved: true, schemaVersion: 64 }];
  }

  const ctx = {
    root, instance,
    async run(pkg, target, args) {
      const [command, answer] = await execute(pkg, target, args);
      const result = await answered(`${target.name} ${pkg} ${command}`, answer, { plan: planOf(target), directory: args[args.indexOf("--backup-dir") + 1], data: target.data });
      return Object.hasOwn(result, "status") ? result : ok(result);
    },
    async serve(pkg, target, extra, action) { assert.deepEqual(extra, []); await answered(`${target.name} ${pkg} start`, {}); return action({}); },
    async read(target, query) {
      const { history, plan, writes } = states.get(target);
      if (query === databaseContents) return answered(`${target.name} contents`, { history, writes });
      assert.equal(query, observe);
      return answered(`${target.name} observe`, { registry: structuredClone(REGISTRIES[history]), catalogue: structuredClone(CATALOGUE),
        marker: history === "released" ? null : [{ singleton: 1, state: "complete", plan_hash: plan }] });
    },
    async files(target) { return { database: await readOr(join(target.data, "state.sqlite3"), null), plan: await readOr(planOf(target), null) }; },
  };
  const matrices = {
    async checkRefusals(passed, target, kind) {
      assert.equal(passed, ctx);
      assert.equal(states.get(target).history, kind === "frozen" ? "candidate" : "provisional");
      return answered(`refusals ${kind} ${target.name}`, kind === "frozen" ? 3 : 11);
    },
    async checkBackups(passed, upgraded, preBackup, before) {
      assert.equal(passed, ctx);
      assert.equal(states.get(upgraded).history, "provisional");
      assert.equal(basename(preBackup), `pre-upgrade-v49-${UUID}`);
      // Read while the installation was still the released one.
      assert.equal(before.history, "released");
      const restored = await instance("restored");
      await write(restored, states.get(restored), "candidate", "b".repeat(64));
      return answered(`backups ${upgraded.name}`, restored);
    },
  };
  let value = null, message = null;
  try { value = await proveProvisional(ctx, matrices); }
  catch (error) { if (error?.code === "ERR_ASSERTION") throw error; ({ message } = error); assert.equal(safeFailure(error), message); }
  return { value, message, events };
}
/** The failure after `edit` has altered the value of one event, and that this event was the last one. */
async function failure(t, event, edit) {
  const { message, events } = await run(t, async (name, value, context) => name === event ? edit(value, context) : undefined);
  assert.ok(events.includes(event), event);
  return { message, last: events.at(-1) };
}
const altered = fields => value => { Object.assign(value, fields); };

test("the entry takes the runtime alone", () => {
  assert.equal(typeof checkProvisional, "function");
  assert.equal(checkProvisional.length, 1);
});

test("fresh, upgraded and stale provisional states run in order, each package only forward", async t => {
  const { value, message, events } = await run(t);
  assert.equal(message, null);
  assert.deepEqual(events, [
    "pre-fresh provisional auth token generate", "pre-fresh provisional start", "pre-fresh observe", "pre-fresh provisional confirmation", "refusals fresh pre-fresh",
    "pre-upgraded 0.2.0 identity bootstrap-owner", "pre-upgraded 0.2.0 identity create-knowledge-project", "pre-upgraded 0.2.0 auth token generate", "pre-upgraded 0.2.0 start",
    "pre-upgraded observe", "pre-upgraded contents", "pre-upgraded provisional upgrade inspect", "pre-upgraded provisional upgrade apply", "pre-upgraded provisional confirmation",
    "pre-upgraded observe", "refusals upgraded pre-upgraded", "backups pre-upgraded", "restored observe",
    "pre-stale 0.2.0 identity bootstrap-owner", "pre-stale 0.2.0 identity create-knowledge-project", "pre-stale 0.2.0 auth token generate", "pre-stale 0.2.0 start",
    "pre-stale observe", "pre-stale provisional upgrade inspect", "pre-stale candidate stale apply",
    "pre-stale candidate auth fence inspect", "pre-stale candidate upgrade inspect", "pre-stale candidate upgrade apply", "pre-stale candidate confirmation",
    "pre-stale observe", "refusals frozen pre-stale",
  ]);
  const { applyMs, ...fixed } = value;
  assert.ok(Number.isSafeInteger(applyMs) && applyMs >= 0);
  assert.deepEqual(fixed, {
    schema: 64, registrySteps: 64, planSteps: 15, refusals: { fresh: 11, upgraded: 11, frozen: 3 },
    stalePlanRefused: true, backups: { provisionalRefused: true, releasedRestored: true }, frozenUpgrades: 2,
  });
  assert.deepEqual(reportableCoverage(value), value);
  assert.ok(JSON.stringify(value).length < 500);
});

test("every registry is exactly the one of its own build", async t => {
  const other = "registry differs from its literal steps";
  const row = (version, fields) => value => { Object.assign(value.registry[version - 1], fields); };
  for (const [event, edit, message] of [
    // The frozen history is not a provisional one, and the other way round.
    ["pre-fresh observe", row(50, { checksum: transitionSteps(49)[0].checksum }), `archive: fresh provisional ${other}`],
    ["restored observe", row(50, { checksum: OLD_STEP_50 }), `archive: restored candidate ${other}`],
    // No other step may differ, and none may be missing.
    ["pre-fresh observe", row(51, { checksum: "0".repeat(64) }), `archive: fresh provisional ${other}`],
    ["pre-fresh observe", row(50, { name: "other" }), `archive: fresh provisional ${other}`],
    ["pre-fresh observe", value => { value.registry.pop(); }, `archive: fresh provisional ${other}`],
    ["restored observe", value => { value.registry.pop(); }, `archive: restored candidate ${other}`],
  ]) assert.deepEqual(await failure(t, event, edit), { message, last: event });
  // The same event happens before and after the upgrade, so these look at the state.
  for (const [name, label] of [["pre-upgraded", "upgraded provisional"], ["pre-stale", "upgraded candidate"]]) {
    const released = await failure(t, `${name} observe`, value => { if (value.marker === null) value.registry.pop(); });
    assert.equal(released.message, "archive: release 0.2.0 registry differs from the frozen steps");
    const finished = await failure(t, `${name} observe`, value => { if (value.marker !== null) value.registry[63].checksum = "0".repeat(64); });
    assert.deepEqual(finished, { message: `archive: ${label} ${other}`, last: `${name} observe` });
  }
});

test("a finished database has its indexes and a complete marker with its own plan", async t => {
  const finished = edit => value => { if (value.marker !== null) edit(value); };
  const pending = finished(value => { value.marker[0].state = "pending"; }), planned = plan => finished(value => { value.marker[0].plan_hash = plan; });
  for (const [event, edit, message] of [
    ["pre-fresh observe", value => { value.catalogue.pop(); }, "archive: fresh provisional lacks a required index"],
    ["pre-fresh observe", planned("a".repeat(64)), "archive: fresh provisional upgrade marker records another plan"],
    ["pre-upgraded observe", pending, "archive: upgraded provisional upgrade marker is not complete"],
    ["pre-upgraded observe", planned("a".repeat(64)), "archive: upgraded provisional marker records another plan"],
    ["restored observe", pending, "archive: restored candidate upgrade marker is not complete"],
    ["restored observe", planned(null), "archive: restored candidate upgrade marker records another plan"],
    ["pre-stale observe", planned(sha256(canonical({ kind: "worktree-control/upgrade-plan", format: 2, source: 49, target: 64, steps: STEPS.provisional }))), "archive: candidate recorded the provisional plan"],
  ]) assert.deepEqual(await failure(t, event, edit), { message, last: event });
});

test("a provisional plan that is not its own 15 steps is never applied", async t => {
  const event = "pre-upgraded provisional upgrade inspect";
  const rewritten = (edit, rehash = true) => async (answer, { plan }) => {
    const { payload, sha256: planHash } = JSON.parse(await readFile(plan, "utf8"));
    edit(payload);
    answer.planHash = rehash ? sha256(canonical(payload)) : planHash;
    await writeFile(plan, JSON.stringify({ payload, sha256: answer.planHash }));
  };
  for (const [edit, message] of [
    [rewritten(payload => { payload.steps = STEPS.candidate; }), "archive: provisional plan has other steps"],
    [rewritten(payload => { payload.steps = payload.steps.slice(1); }), "archive: provisional plan has other steps"],
    [rewritten(payload => { payload.source = 64; }), "archive: provisional plan has another format or transition"],
    [rewritten(payload => { payload.steps = STEPS.candidate; }, false), "archive: provisional plan file is another plan"],
    [(_, { plan }) => writeFile(plan, "null"), "archive: provisional plan file is another plan"],
    [(_, { plan }) => rm(plan), "archive: provisional plan file is unreadable"],
    [altered({ state: "fenced" }), "archive: provisional build proposed no upgrade"],
    [altered({ planHash: undefined }), "archive: provisional build proposed no upgrade"],
    [altered({ target: 63 }), "archive: provisional proposal has another source or target"],
    [altered({ marker: "pending" }), "archive: provisional proposal has another marker"],
  ]) assert.deepEqual(await failure(t, event, edit), { message, last: event });
});

test("the provisional upgrade is complete and leaves one backup of schema 49", async t => {
  const event = "pre-upgraded provisional upgrade apply", unapplied = "archive: provisional build did not apply its plan", misplaced = "archive: provisional backup is not in its directory";
  for (const [edit, message] of [
    [altered({ alreadyApplied: true }), unapplied],
    [altered({ planHash: "a".repeat(64) }), unapplied],
    [altered({ planRemoved: false }), unapplied],
    [altered({ schemaVersion: 63 }), unapplied],
    [altered({ backup: null }), misplaced],
    [answer => { answer.backup = answer.backup.replace("-v49-", "-v64-"); }, misplaced],
    [(answer, { data }) => { answer.backup = join(data, basename(answer.backup)); }, misplaced],
    [(_, { directory }) => writeFile(join(directory, "other"), ""), "archive: provisional build left other entries beside its backup"],
    [answer => writeFile(join(answer.backup, "state.sqlite3"), "another database"), "archive: backup tree does not match its manifest"],
  ]) assert.deepEqual(await failure(t, event, edit), { message, last: event });
  const confirmation = "pre-upgraded provisional confirmation";
  for (const [fields, message] of [
    [{ marker: "pending" }, "archive: provisional database is not current"],
    [{ schemaVersion: 63 }, "archive: provisional database has another schema"],
    [{ appliedPlan: null }, "archive: provisional database records another plan"],
    [{ planHash: "a".repeat(64) }, "archive: provisional database records another plan"],
  ]) assert.deepEqual(await failure(t, confirmation, altered(fields)), { message, last: confirmation });
});

test("the candidate refuses the provisional plan for its steps alone, and changes nothing", async t => {
  const event = "pre-stale candidate stale apply", other = "archive: candidate did not refuse the provisional plan for its steps";
  const body = (code, text, rest = {}) => `${JSON.stringify({ code, error: `${code}: ${text} Next step: upgrade inspect.`, nextStep: "upgrade inspect", ...rest })}\n`;
  const steps = "The plan's schema steps differ from this release's.";
  assert.equal(body("upgrade_step_mismatch", steps), `${STALE}\n`);
  for (const [edit, message] of [
    [altered({ stderr: body("upgrade_base_changed", "The database changed.") }), other],
    [altered({ stderr: body("upgrade_step_mismatch", steps, { state: "upgrade_needed" }) }), other],
    [altered({ stderr: `${STALE}\nanother line\n` }), other],
    [altered({ stdout: "text" }), other],
    [altered({ status: 2 }), other],
    [altered({ status: 0 }), other],
    [(_, { directory }) => mkdir(join(directory, `pre-upgrade-v49-${UUID}`)), "archive: refused upgrade left a backup"],
    [(_, { data }) => writeFile(join(data, "state.sqlite3"), "changed"), "archive: refused upgrade changed the installation"],
    [(_, { plan }) => rm(plan), "archive: refused upgrade changed the installation"],
  ]) assert.deepEqual(await failure(t, event, edit), { message, last: event });
});

test("each matrix must count refusals, the same for both provisional databases", async t => {
  const none = "archive: refusal matrix counted no refusals";
  for (const [event, count, message] of [
    ["refusals fresh pre-fresh", 0, none], ["refusals fresh pre-fresh", "11", none],
    ["refusals upgraded pre-upgraded", 10, "archive: provisional databases met different refusal matrices"],
    ["refusals frozen pre-stale", 0, none],
  ]) assert.deepEqual(await failure(t, event, () => count), { message, last: event });
});

test("a failed command is reported without its output", async t => {
  const secret = "/private/secret-token", failed = () => ({ status: 1, stdout: secret, stderr: secret });
  for (const [event, message] of [
    ["pre-fresh provisional auth token generate", "archive: provisional installation failed"],
    ["pre-fresh provisional confirmation", "archive: provisional upgrade confirmation failed"],
    ["pre-upgraded 0.2.0 auth token generate", "archive: release installation token failed"],
    ["pre-upgraded provisional upgrade inspect", "archive: provisional upgrade inspection failed"],
    ["pre-upgraded provisional upgrade apply", "archive: provisional upgrade failed"],
    ["pre-stale candidate upgrade apply", "archive: candidate upgrade failed"],
  ]) assert.deepEqual(await failure(t, event, failed), { message, last: event });
  const unreadable = await failure(t, "pre-upgraded provisional upgrade inspect", () => ({ status: 0, stdout: secret, stderr: "" }));
  assert.equal(unreadable.message, "archive: provisional upgrade inspection returned no JSON");
});
