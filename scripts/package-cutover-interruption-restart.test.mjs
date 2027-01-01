import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { transitionSteps } from "./package-cutover-manifest.mjs";
import { checkRestart } from "./package-cutover-interruption-restart.mjs";
import { canonical } from "./package-cutover-upgrade.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const ADDRESS = "http://127.0.0.1:4321", CHUNK = 64 * 1024;
const uuid = number => `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`;
const tokenOf = number => `wsi_${uuid(number)}_${String(number).padStart(64, "0")}`;
const STALE = {
  code: "upgrade_base_changed",
  error: "upgrade_base_changed: The database or its security witness changed after the plan was written or the earlier page was read. Next step: upgrade inspect.",
  nextStep: "upgrade inspect",
};
const ok = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const refusedBy = body => ({ status: 1, stdout: "", stderr: `a line before it\n${JSON.stringify(body)}\n` });

/**
 * Runs the case against a stand-in for the runtime and both packages. It keeps real files, and its database is a token's
 * number and filler. Every step has a name, with its turn from the second on; `change[name]` runs after the step with its
 * answer and the files, and may replace the answer.
 */
async function run(t, change = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-re-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const base = join(root, "instances", "cut-b"), instance = Object.freeze({ name: "cut-b", data: join(base, "data"), state: join(base, "state"), home: join(base, "home") });
  const database = join(instance.data, "state.sqlite3"), plan = join(`${database}.upgrade`, "plan.json"), scratch = `${database}.rehearsal`;
  const locks = [`${database}.owner.lock`, join(instance.state, "controller.lock")];
  const paths = { root, instance, database, plan, scratch, locks, backups: [] }, steps = [], turns = new Map();
  let tokens = 0, backups = 0, applied = null;

  const step = async (name, answer) => {
    const turn = (turns.get(name) ?? 0) + 1, label = turn === 1 ? name : `${name} ${turn}`;
    turns.set(name, turn);
    steps.push(label);
    return await change[label]?.(answer, paths) ?? answer;
  };
  const issue = async () => { await writeFile(database, String(tokens += 1).padEnd(3 * CHUNK, "x")); return { token: tokenOf(tokens) }; };
  const preflight = async () => sha256(await readFile(database));
  const unlock = () => Promise.all(locks.map(path => rm(path, { force: true })));
  const backUp = async directory => {
    const path = join(directory, `pre-upgrade-v49-${uuid(backups += 1)}`), bytes = await readFile(database);
    await mkdir(path, { mode: 0o700 });
    await writeFile(join(path, "state.sqlite3"), bytes);
    await writeFile(join(path, "manifest.json"), JSON.stringify({ formatVersion: 1, database: { file: "state.sqlite3", size: bytes.length, sha256: sha256(bytes), schemaVersion: 49 } }));
    paths.backups.push(path);
    return path;
  };
  const inspect = async () => {
    await unlock();
    if (applied) return { state: "current", nextStep: "none", schemaVersion: 64, target: 64, marker: "complete", appliedPlan: applied };
    const payload = { kind: "worktree-control/upgrade-plan", format: 2, base: await preflight(), source: 49, target: 64, steps: transitionSteps(49).map(each => ({ ...each })) }, planHash = sha256(canonical(payload));
    await mkdir(dirname(plan), { recursive: true, mode: 0o700 });
    await writeFile(plan, JSON.stringify({ payload, sha256: planHash }), { mode: 0o600 });
    return { state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: 49, target: 64, marker: "absent", appliedPlan: null, preflight: payload.base, planHash };
  };
  const apply = async (hash, directory) => {
    const stored = JSON.parse(await readFile(plan, "utf8"));
    assert.equal(stored.sha256, hash);
    if (stored.payload.base !== await preflight()) return refusedBy(STALE);
    const backup = await backUp(directory);
    await rm(scratch, { recursive: true });
    await rm(plan);
    applied = hash;
    return ok({ state: "current", alreadyApplied: false, planHash: hash, backup, planRemoved: true, schemaVersion: 64 });
  };
  const commands = {
    "0.2.0 identity bootstrap-owner": () => ok({ token: "owner" }),
    "0.2.0 identity create-knowledge-project": () => ok({}),
    "0.2.0 auth token generate": async () => ok(await issue()),
    "0.2.0 auth token rotate": async () => ok(await issue()),
    "0.2.0 auth status": () => ok({ mode: "token", activeMode: null, configuredMode: "token", restartRequired: false, token: { id: uuid(tokens), prefix: `wsi_${uuid(tokens)}`, createdAt: "2027-01-01T00:00:00.000Z" }, generation: tokens }),
    "candidate auth fence inspect": () => ok({ code: "security_fence_current", trusted: true, establishmentAllowed: false, schemaVersion: 49, nextStep: "upgrade inspect", preflight: "a".repeat(64) }),
    "candidate upgrade inspect": async () => ok(await inspect()),
    "candidate upgrade apply": args => apply(args[3], args[5]),
  };
  const files = async () => {
    const found = {};
    for (const entry of await readdir(base, { recursive: true, withFileTypes: true })) {
      const path = join(entry.parentPath, entry.name);
      if (entry.isFile() && !locks.includes(path)) found[path.slice(base.length + 1)] = sha256(await readFile(path));
    }
    return found;
  };
  // No request leaves this process.
  const mocked = t.mock.method(globalThis, "fetch", async (url, { method, headers }) => {
    assert.deepEqual([url, method], [`${ADDRESS}/api/dashboard`, "GET"]);
    const accepted = headers.authorization === `Bearer ${tokenOf(tokens)}`;
    const answer = await step(accepted ? "read" : "refusal", accepted ? { status: 200, body: { projects: [], authentication: { mode: "token" } } } : { status: 401, body: { error: "refused" } });
    return new Response(JSON.stringify(answer.body), { status: answer.status });
  });
  const ctx = {
    root, files,
    instance: async name => { assert.equal(name, "cut-b"); for (const path of [instance.data, instance.state, instance.home]) await mkdir(path, { recursive: true, mode: 0o700 }); return instance; },
    run: async (pkg, target, args) => {
      assert.equal(target, instance);
      const flag = args.findIndex(arg => arg.startsWith("--")), name = [pkg, ...args.slice(0, flag < 0 ? undefined : flag)].join(" ");
      return step(name, await commands[name](args));
    },
    serve: async (pkg, target, extra, action) => {
      assert.deepEqual([pkg, target, extra], ["0.2.0", instance, []]);
      await action({ url: ADDRESS });
      await step("serve", null);
    },
    interrupt: async (target, args, point) => {
      assert.equal(target, instance);
      assert.deepEqual([args[0], args[1], args[2], args[4], args.length, point], ["upgrade", "apply", "--expect", "--backup-dir", 6, "rehearsal-copy"]);
      assert.deepEqual([dirname(args[5]), await readdir(args[5])], [root, []]);
      const backup = await backUp(args[5]);
      await mkdir(scratch, { mode: 0o700 });
      await writeFile(join(scratch, "rehearsal.json"), JSON.stringify({ format: 1, purpose: "maintenance-rehearsal", binding: "b".repeat(64) }), { mode: 0o600 });
      await writeFile(join(scratch, "state.sqlite3"), (await readFile(join(backup, "state.sqlite3"))).subarray(0, CHUNK), { mode: 0o600 });
      for (const path of locks) await writeFile(path, "dead");
      return step("interrupt", { ms: 5, point, bytes: CHUNK });
    },
    returnPoint: target => { assert.equal(target, instance); return step("return point", null); },
    returnTo: target => { assert.equal(target, instance); return step("return", null); },
  };
  let value = null, message = null;
  try { value = await checkRestart(ctx); }
  catch (error) { ({ message } = error); assert.equal(safeFailure(error), message); }
  finally { mocked.mock.restore(); }
  return { value, message, steps, paths };
}
const altered = fields => answer => ok({ ...JSON.parse(answer.stdout), ...fields });

test("0.2.0 goes on after the interruption, its write makes the plan stale, and a new plan upgrades", async t => {
  const { value, message, steps, paths } = await run(t);
  assert.equal(message, null);
  assert.deepEqual(Object.keys(value), ["afterReturnMs"]);
  assert.ok(Number.isSafeInteger(value.afterReturnMs) && value.afterReturnMs >= 0);
  assert.deepEqual(steps, [
    "0.2.0 identity bootstrap-owner", "0.2.0 identity create-knowledge-project", "0.2.0 auth token generate", "serve", "0.2.0 auth token rotate",
    "return point", "candidate auth fence inspect", "candidate upgrade inspect", "interrupt", "candidate upgrade inspect 2", "return",
    "read", "refusal", "serve 2", "0.2.0 auth status", "0.2.0 auth token rotate 2",
    "candidate upgrade apply", "candidate auth fence inspect 2", "candidate upgrade inspect 3", "candidate upgrade apply 2", "candidate upgrade inspect 4",
  ]);
  // The interrupted run and the last one each made a backup, the refused one none.
  assert.equal(paths.backups.length, 2);
  const directories = (await readdir(paths.root)).filter(name => name.startsWith("backup-"));
  assert.deepEqual((await Promise.all(directories.map(async name => (await readdir(join(paths.root, name))).length))).sort(), [0, 1, 1]);
});

test("an interruption with other evidence or other remains is refused", async t => {
  const remains = action => ({ interrupt: async (answer, paths) => { await action(paths); return answer; } });
  const copy = ({ scratch }) => join(scratch, "state.sqlite3"), marker = ({ scratch }) => join(scratch, "rehearsal.json");
  const unusable = "interruption returned no usable evidence", other = "interrupted rehearsal left another copy";
  for (const [change, problem] of [
    [{ interrupt: () => ({ ms: 5, point: "backup-copy", bytes: CHUNK }) }, unusable],
    ...[0, CHUNK + 1, 1.5, undefined].map(bytes => [{ interrupt: () => ({ ms: 5, point: "rehearsal-copy", bytes }) }, unusable]),
    [{ interrupt: () => ({ ms: 5, point: "rehearsal-copy", bytes: CHUNK - 1 }) }, other],
    [remains(({ backups }) => rm(backups[0], { recursive: true })), "interrupted upgrade left no single backup"],
    [remains(({ backups }) => mkdir(join(dirname(backups[0]), "other"))), "interrupted upgrade left no single backup"],
    [remains(({ backups }) => rm(join(backups[0], "manifest.json"))), "candidate pre-upgrade backup does not match its manifest"],
    [remains(paths => rm(copy(paths))), other],
    [remains(paths => writeFile(copy(paths), "y".repeat(CHUNK))), other],
    [remains(paths => chmod(copy(paths), 0o644)), "interrupted rehearsal is not private"],
    [remains(({ scratch }) => chmod(scratch, 0o755)), "interrupted rehearsal is not private"],
    [remains(paths => writeFile(marker(paths), "private text")), "interrupted rehearsal has no marker"],
    [remains(paths => writeFile(marker(paths), JSON.stringify({ purpose: "maintenance-rehearsal", format: 1, binding: "b".repeat(64) }))), "interrupted rehearsal has another marker"],
    [remains(({ plan }) => rm(plan)), "interrupted upgrade left other files"],
    [remains(({ scratch }) => writeFile(join(scratch, "other"), "")), "interrupted upgrade changed the released installation"],
    [remains(({ database }) => writeFile(database, "changed")), "interrupted upgrade changed the released installation"],
    [remains(({ locks }) => rm(locks[1])), "interrupted upgrade did not hold both locks"],
  ]) assert.equal((await run(t, change)).message, `archive: ${problem}`);
});

test("0.2.0 returns only after an inspection that proposes the same plan and frees both locks", async t => {
  const again = "candidate upgrade inspect 2";
  for (const [change, problem] of [
    [{ [again]: async (_, { locks }) => { await writeFile(locks[0], "held"); } }, "candidate inspection left an ownership lock"],
    [{ [again]: async (_, { scratch }) => { await writeFile(join(scratch, "state.sqlite3"), "changed"); } }, "candidate inspection changed what the interruption left"],
    [{ [again]: altered({ state: "current" }) }, "candidate proposed no upgrade of the released database"],
    [{ [again]: altered({ planHash: "c".repeat(64) }) }, "candidate plan file is another plan"],
    [{ [again]: altered({ preflight: "c".repeat(64) }) }, "candidate plan is bound to another base"],
    [{ "candidate auth fence inspect": altered({ trusted: false }) }, "released fence is not in its expected state"],
  ]) {
    const { message, steps } = await run(t, change);
    assert.equal(message, `archive: ${problem}`);
    assert.ok(!steps.includes("return"));
  }
  // The runtime's own refusal passes through, and nothing of the release runs after it.
  const { message, steps } = await run(t, { return: () => { throw new Error("archive: instance changed since its return point"); } });
  assert.equal(message, "archive: instance changed since its return point");
  assert.equal(steps.at(-1), "return");
});

test("the returned release serves its token holder alone and leaves the interrupted run's files", async t => {
  const touched = async (_, { scratch }) => { await rm(join(scratch, "rehearsal.json")); }, rewritten = async (_, { plan }) => { await writeFile(plan, "{}"); };
  for (const [change, problem] of [
    [{ read: () => ({ status: 401, body: {} }) }, "hop seed returned read was refused"],
    [{ read: () => ({ status: 200, body: { projects: [], authentication: { mode: "open" } } }) }, "returned controller answered with another installation"],
    [{ read: () => ({ status: 200, body: { projects: [{}], authentication: { mode: "token" } } }) }, "returned controller answered with another installation"],
    [{ refusal: () => ({ status: 200, body: {} }) }, "hop seed altered token check was refused"],
    [{ "serve 2": touched }, "interrupted upgrade left other files"],
    [{ "serve 2": rewritten }, "released restart changed what the interruption left"],
    [{ "0.2.0 auth status": altered({ mode: "open" }) }, "returned installation has another authentication policy"],
    [{ "0.2.0 auth status": altered({ token: null }) }, "returned installation has another authentication policy"],
    [{ "0.2.0 auth token rotate 2": () => ok({ token: "private" }) }, "returned token rotation returned no token"],
    [{ "0.2.0 auth token rotate 2": () => ok({ token: tokenOf(2) }) }, "returned token rotation kept the token"],
    [{ "0.2.0 auth token rotate 2": rewritten }, "released write changed what the interruption left"],
  ]) assert.equal((await run(t, change)).message, `archive: ${problem}`);
});

test("the stale plan is refused with its exact body, without a backup or a change", async t => {
  const stale = "candidate upgrade apply", differently = "candidate did not refuse the stale plan as changed";
  for (const [change, problem] of [
    [() => ok({ state: "current" }), differently],
    [() => refusedBy({ ...STALE, state: "upgrade_needed" }), differently],
    [() => refusedBy({ ...STALE, code: "upgrade_plan_mismatch" }), differently],
    [answer => ({ ...answer, status: 2 }), differently],
    [answer => ({ ...answer, stdout: "private" }), differently],
    [answer => ({ ...answer, stderr: `${answer.stderr}private\n` }), differently],
    [async (_, { database }) => { await writeFile(database, "changed"); }, "refused stale plan changed the installation"],
    [async (_, { root, backups }) => { for (const name of await readdir(root)) if (name.startsWith("backup-") && dirname(backups[0]) !== join(root, name)) await writeFile(join(root, name, "other"), ""); }, "refused stale plan left a backup"],
  ]) assert.equal((await run(t, { [stale]: change })).message, `archive: ${problem}`);
});

test("the retry needs a new plan, removes the interrupted rehearsal and keeps the earlier backup", async t => {
  const retry = "candidate upgrade apply 2";
  // Only the printed preflight is the old one here: the plan file still holds the base of the changed database.
  let first;
  const repeated = await run(t, {
    "candidate upgrade inspect": answer => { first = JSON.parse(answer.stdout); },
    "candidate upgrade inspect 3": answer => altered({ preflight: first.preflight })(answer),
  });
  assert.equal(repeated.message, "archive: candidate proposed the stale plan again");
  assert.ok(!repeated.steps.includes(retry));
  for (const [change, problem] of [
    [async (_, { scratch }) => { await mkdir(scratch); }, "retry left the interrupted rehearsal"],
    [async (_, { backups }) => { await writeFile(join(backups[0], "state.sqlite3"), "changed"); }, "retry changed the backup of the interrupted run"],
    [() => ({ status: 1, stdout: "", stderr: "private" }), "candidate upgrade failed"],
  ]) assert.equal((await run(t, { [retry]: change })).message, `archive: ${problem}`);
});
