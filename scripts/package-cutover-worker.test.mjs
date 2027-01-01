import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { setImmediate as turn } from "node:timers/promises";
import { safeFailure } from "./package-archive-baselines.mjs";
import { reportableCoverage } from "./package-cutover-baselines.mjs";
import { checkWorker, proveWorker, registrationEvents } from "./package-cutover-worker.mjs";

// The checkout's own driver, as in the runtime's test. The query under test runs on a real database in memory.
const Database = createRequire(import.meta.url)("better-sqlite3");

const uuid = digit => `00000000-0000-4000-8000-${String(digit).padStart(12, "0")}`;
const token = (prefix, digit) => `${prefix}_${uuid(digit)}_${"a".repeat(64)}`;
const SHARED = { workerId: "cutover-worker", workerName: "Cutover worker", workerPrincipalId: uuid(1), remoteId: "cutover-remote" };
const SEEDS = {
  broker: { ...SHARED, registrationId: uuid(11), ownerId: uuid(12), ownerToken: token("wts", 13), installationToken: token("wsi", 14),
    workerToken: token("wts", 15), credentialId: uuid(15), provisionFile: "/root/provision-a/provision.json" },
  worker: { ...SHARED, registrationId: uuid(21), ownerId: uuid(22), ownerToken: token("wts", 23), installationToken: token("wsi", 24),
    workerToken: null, credentialId: null, provisionFile: "/root/provision-b/provision.json" },
};
const MAPPINGS = { broker: { remoteProjectId: uuid(31), localProjectId: uuid(32) }, worker: { remoteProjectId: uuid(41), localProjectId: uuid(42) } };
const URLS = { broker: "http://127.0.0.1:4321", worker: "http://127.0.0.1:4322" };
const REGISTERED = { workerId: "cutover-worker", name: "Cutover worker", projectId: uuid(31), presetIds: ["node:test"], accountId: null, generation: 1 };
const PROVISION_REMOVED = "remote-verification provision was removed. Use: worker register PROJECT_ID --worker ID --name NAME --preset ID";
const REVOKE_REMOVED = "remote-verification revoke-token was removed: workers have no tokens of their own. Use: account token-revoke ACCOUNT_ID TOKEN_ID (better-auth mode), or auth token rotate (token mode)";
const UNAVAILABLE = { category: "conflict", status: 409, reason: "worker_unavailable", retry: "none", effect: "not_started" };
const ok = value => ({ status: 0, stdout: `${JSON.stringify(value, null, 2)}\n`, stderr: "" });
const refusal = line => ({ status: 1, stdout: "", stderr: `a warning\n${line}\n` });
const ORDER = ["seed broker", "seed worker", "snapshot broker", "snapshot worker", "plan broker", "apply broker", "plan worker", "apply worker",
  "verify broker", "verify worker", "provision", "revoke-token", "start worker", "session worker", "stop worker",
  "start broker", "session broker", "withdrawal", "registration", "replay", "stop broker", "verify registered broker", "verify worker again"];

/**
 * Runs the case on a stand-in for the runtime, the CLI and the other steps. `edits` changes the result of a labelled step,
 * and an edit also gets the two installations. Returns the coverage or the safe failure, with the steps in their order.
 */
async function run(t, edits = {}, { verifications = 1 } = {}) {
  const labels = [], installations = {}, snapshots = { broker: { opaque: "broker" }, worker: { opaque: "worker" } }, answers = new Map();
  let running = null;
  for (const name of ["broker", "worker"]) {
    const db = new Database(":memory:");
    t.after(() => db.close());
    db.exec("CREATE TABLE controller_audit_events(event_type TEXT, actor TEXT); INSERT INTO controller_audit_events VALUES('remote.worker_saved', 'owner');");
    installations[name] = { name, db, files: { "data/state.sqlite3": "digest" }, record: () => db.exec("INSERT INTO controller_audit_events VALUES('remote.worker_registered', 'operator')") };
  }
  const step = async (label, value) => { labels.push(label); return edits[label] ? edits[label](value, installations) : value; };
  const stopped = () => assert.equal(running, null, "files and rows are read only while nothing runs");

  const removed = (args, env) => {
    stopped();
    assert.deepEqual(env, { WORKTREE_CONTROL_OWNER_TOKEN: SEEDS.broker.ownerToken });
    const [, verb, ...options] = args;
    if (verb === "provision") { assert.deepEqual(options, ["--file", SEEDS.broker.provisionFile]); return step("provision", refusal(PROVISION_REMOVED)); }
    assert.deepEqual([verb, ...options], ["revoke-token", "--credential-id", SEEDS.broker.credentialId]);
    return step("revoke-token", refusal(REVOKE_REMOVED));
  };
  const register = (args, env) => {
    assert.equal(running, "broker", "only a served broker registers a worker");
    assert.equal(env, undefined);
    const [options, rest] = [args.slice(0, 7), args.slice(7)];
    assert.deepEqual(options, ["worker", "register", MAPPINGS.broker.remoteProjectId, "--worker", "cutover-worker", "--name", "Cutover worker"]);
    if (rest[0] === "--no-presets") { assert.equal(rest.length, 1); return step("withdrawal", refusal(JSON.stringify({ error: UNAVAILABLE }))); }
    assert.deepEqual(rest.slice(0, 3), ["--preset", "node:test", "--idempotency-key"]);
    assert.equal(rest.length, 4);
    // As the candidate does, a known key is answered from the stored result and changes nothing.
    if (answers.has(rest[3])) return step("replay", ok(answers.get(rest[3])));
    answers.set(rest[3], REGISTERED);
    installations.broker.record();
    return step("registration", ok(REGISTERED));
  };
  const ctx = {
    async instance(name) { return installations[name]; },
    async run(pkg, instance, args, env) {
      assert.deepEqual([pkg, instance.name], ["candidate", "broker"]);
      for (const secret of [SEEDS.broker.ownerToken, SEEDS.broker.installationToken, SEEDS.broker.workerToken]) assert.ok(!args.includes(secret), "no credential is an argument");
      return args[0] === "remote-verification" ? removed(args, env) : register(args, env);
    },
    async serve(pkg, instance, extra, action) {
      assert.deepEqual([pkg, extra, running], ["candidate", [], null]);
      await step(`start ${instance.name}`, null);
      running = instance.name;
      try { return await action({ port: 4321, url: URLS[instance.name] }); } finally { running = null; await step(`stop ${instance.name}`, null); }
    },
    async files(instance) { stopped(); return { ...instance.files }; },
    async read(instance, query) { stopped(); return query(instance.db); },
  };
  const verified = { broker: 0, worker: 0 };
  const steps = {
    async seedWorker(passed, { name }, ...principal) {
      assert.equal(passed, ctx);
      assert.deepEqual(principal, name === "broker" ? [] : [SHARED.workerPrincipalId], "only the principal ID passes between the installations");
      return step(`seed ${name}`, SEEDS[name]);
    },
    async snapshotWorker(passed, { name }, seed) { assert.deepEqual([passed, seed], [ctx, SEEDS[name]]); return step(`snapshot ${name}`, snapshots[name]); },
    async upgrade(passed, { name }, schema, mapping, verify) {
      assert.deepEqual([passed, schema, mapping], [ctx, 49, null]);
      // As in the real upgrade, nothing is applied before the callback has settled, and its failure ends the upgrade.
      for (let index = 0; index < verifications; index += 1) await verify(`plan of ${name}`, `payload of ${name}`);
      return step(`apply ${name}`, { backup: "/root/backup", establishmentBackup: null, applyMs: name === "broker" ? 5 : 7 });
    },
    // Not async itself, so that an edit decides whether this verifier throws, returns or hands back a promise, which the case must await.
    verifyWorkerPlan(plan, payload, seed) {
      const name = seed === SEEDS.broker ? "broker" : "worker";
      assert.deepEqual([plan, payload, seed], [`plan of ${name}`, `payload of ${name}`, SEEDS[name]]);
      labels.push(`plan ${name}`);
      return edits[`plan ${name}`] ? edits[`plan ${name}`](MAPPINGS[name]) : MAPPINGS[name];
    },
    async verifyWorkerState(passed, { name }, seed, snapshot, mapping, registered) {
      stopped();
      assert.deepEqual([passed, seed, snapshot, mapping], [ctx, SEEDS[name], snapshots[name], MAPPINGS[name]]);
      verified[name] += 1;
      assert.equal(registered, name === "broker" && verified.broker === 2, "only the broker is registered, and only at the end");
      await step(registered ? "verify registered broker" : verified[name] === 1 ? `verify ${name}` : "verify worker again", undefined);
    },
    async checkSession(url, mode, accepted, rejected) {
      const name = running, { ownerToken, installationToken, workerToken } = SEEDS[name];
      assert.deepEqual([url, mode, accepted, rejected], [URLS[name], "token", installationToken, name === "broker" ? [ownerToken, workerToken] : [ownerToken]]);
      await step(`session ${name}`, undefined);
    },
  };
  let value = null, message = null;
  try { value = await proveWorker(ctx, steps); }
  catch (error) { if (error?.code === "ERR_ASSERTION") throw error; ({ message } = error); assert.equal(safeFailure(error), message); }
  return { value, message, labels };
}
/** The failure after one changed step, and the step at which the case stopped. */
async function failure(t, label, edit, options) {
  const { value, message, labels } = await run(t, { [label]: edit }, options);
  assert.equal(value, null);
  return [message, labels.at(-1)];
}
const changed = fields => value => ({ ...value, ...fields });
const throwing = problem => () => { throw new Error(`archive: ${problem}`); };

test("only the released 0.2.0 is a baseline, and nothing runs for another", async () => {
  for (const baseline of [undefined, null, "0.1.1", "0.2", "candidate"]) await assert.rejects(checkWorker({}, baseline), { message: "archive: unsupported worker baseline" });
});

test("both upgrades are verified before the broker alone registers the worker once", async t => {
  const { value, message, labels } = await run(t);
  assert.equal(message, null);
  assert.deepEqual(labels, ORDER);
  assert.deepEqual(value, {
    sourceSchema: 49, installations: 2, applyMs: { broker: 5, worker: 7 }, workerCredentialRevoked: true, removedCommandsRefused: 2, tokenSessions: 2,
    credentialsRefusedByKind: 3, unregisteredWithdrawalRefused: true, brokerRegistrations: 1, workerRegistrations: 0, registrationReplayed: true, generation: 1,
  });
});

test("the coverage is short and holds no text", async t => {
  // What the other steps return beside the values in use must not reach the report.
  const { value } = await run(t, { "apply broker": changed({ note: "private" }), "verify broker": () => "private" });
  assert.deepEqual(reportableCoverage(value), value);
  assert.ok(JSON.stringify(value).length < 2_000);
  const plain = each => each !== null && typeof each === "object" ? Object.values(each).every(plain) : typeof each === "boolean" || Number.isSafeInteger(each);
  assert.ok(plain(value));
});

test("seeds that are incomplete or describe no pair stop the case before any upgrade", async t => {
  const incomplete = "archive: worker seed is incomplete", others = "archive: worker seeds are not two installations";
  for (const edit of [() => null, () => undefined, changed({ workerPrincipalId: "" }), changed({ workerPrincipalId: 7 })]) assert.deepEqual(await failure(t, "seed broker", edit), [incomplete, "seed broker"]);
  for (const fields of [{ workerToken: null }, { credentialId: "" }, { provisionFile: undefined }, { ownerToken: "x".repeat(4_097) }]) {
    assert.deepEqual(await failure(t, "seed broker", changed(fields)), [incomplete, "seed worker"]);
  }
  for (const edit of [() => null, changed({ installationToken: null }), changed({ registrationId: "" })]) assert.deepEqual(await failure(t, "seed worker", edit), [incomplete, "seed worker"]);
  for (const fields of [{ workerToken: token("wts", 9) }, { credentialId: uuid(9) }, { credentialId: undefined }]) {
    assert.deepEqual(await failure(t, "seed worker", changed(fields)), ["archive: worker installation holds a worker credential", "seed worker"]);
  }
  for (const fields of [{ workerId: "other" }, { workerName: "Other" }, { workerPrincipalId: uuid(9) }, { remoteId: "other" }]) {
    assert.deepEqual(await failure(t, "seed worker", changed(fields)), ["archive: worker seeds do not describe one worker", "seed worker"]);
  }
  for (const key of ["registrationId", "ownerId", "ownerToken", "installationToken", "provisionFile"]) {
    assert.deepEqual(await failure(t, "seed worker", changed({ [key]: SEEDS.broker[key] })), [others, "seed worker"]);
  }
});

test("a plan that is not approved is never applied, and one that was not checked ends the case", async t => {
  const refuse = throwing("another plan");
  // The second verifier fails only after its call has returned.
  for (const edit of [refuse, async () => { await turn(); refuse(); }]) {
    for (const name of ["broker", "worker"]) assert.deepEqual(await failure(t, `plan ${name}`, edit), ["archive: another plan", `plan ${name}`]);
  }
  let settled = false;
  const late = await run(t, { "plan broker": async mapping => { await turn(); settled = true; return mapping; }, "apply broker": value => { assert.ok(settled, "applied before the verification settled"); return value; } });
  assert.equal(late.message, null);
  const unverified = await run(t, {}, { verifications: 0 });
  assert.deepEqual([unverified.message, unverified.labels.at(-1)], ["archive: worker upgrade plan was not verified", "apply broker"]);
  assert.deepEqual(await failure(t, "plan worker", () => undefined), ["archive: worker upgrade plan was not verified", "apply worker"]);
});

test("an upgrade without a duration, or plans without four new projects, stop the case", async t => {
  for (const applyMs of [undefined, "5", -1, 1.5]) assert.deepEqual(await failure(t, "apply broker", changed({ applyMs })), ["archive: worker upgrade reported no duration", "apply broker"]);
  for (const fields of [{ remoteProjectId: undefined }, { localProjectId: "cutover-remote" }, { remoteProjectId: [uuid(31)] }]) {
    assert.deepEqual(await failure(t, "plan broker", changed(fields)), ["archive: worker upgrade plan names no new projects", "apply worker"]);
  }
  for (const fields of [{ remoteProjectId: uuid(42) }, { remoteProjectId: uuid(31) }, { localProjectId: uuid(31) }]) {
    assert.deepEqual(await failure(t, "plan worker", changed(fields)), ["archive: worker upgrade plans share a project", "apply worker"]);
  }
});

test("a stored state that is not the expected one stops the case where it is read", async t => {
  for (const label of ["snapshot broker", "snapshot worker", "verify broker", "verify worker", "verify registered broker", "verify worker again"]) {
    assert.deepEqual(await failure(t, label, throwing("another state")), ["archive: another state", label]);
  }
});

test("a removed command that runs, answers otherwise or changes a file stops the case before any start", async t => {
  const unrefused = "archive: candidate did not refuse a removed worker command";
  for (const label of ["provision", "revoke-token"]) {
    for (const edit of [() => ok({}), changed({ stdout: "{}" }), changed({ status: 2 }), () => refusal("another refusal"), value => ({ ...value, stderr: `${value.stderr}private\n` })]) {
      assert.deepEqual(await failure(t, label, edit), [unrefused, label]);
    }
    const written = files => (value, { broker }) => { broker.files = files; return value; };
    for (const files of [{ "data/state.sqlite3": "other" }, { "data/state.sqlite3": "digest", "data/new": "digest" }, {}]) {
      assert.deepEqual(await failure(t, label, written(files)), ["archive: removed worker command changed the installation", label]);
    }
  }
  // Each command has an answer of its own.
  assert.deepEqual(await failure(t, "provision", () => refusal(REVOKE_REMOVED)), [unrefused, "provision"]);
});

test("a token-mode session that fails ends the case before the registration", async t => {
  for (const name of ["worker", "broker"]) {
    const { message, labels } = await run(t, { [`session ${name}`]: throwing("another session") });
    assert.equal(message, "archive: another session");
    assert.deepEqual(labels.slice(-2), [`session ${name}`, `stop ${name}`]);
  }
});

test("a worker that nobody registered has no withdrawal, and only for that reason", async t => {
  const other = fields => () => refusal(JSON.stringify({ error: { ...UNAVAILABLE, ...fields } }));
  for (const [edit, problem] of [
    [() => ok({ ...REGISTERED, presetIds: [] }), "candidate did not refuse to withdraw an unregistered worker"],
    [changed({ stdout: "private" }), "candidate did not refuse to withdraw an unregistered worker"],
    [() => refusal("/private/path"), "refused worker withdrawal returned no JSON"],
    [other({ reason: "worker_account_required" }), "candidate refused the worker withdrawal differently"],
    [other({ effect: "unknown" }), "candidate refused the worker withdrawal differently"],
    [other({ workerId: "cutover-worker" }), "candidate refused the worker withdrawal differently"],
  ]) {
    const { message, labels } = await run(t, { withdrawal: edit });
    assert.deepEqual([message, labels.slice(-2)], [`archive: ${problem}`, ["withdrawal", "stop broker"]]);
  }
});

test("a registration or a replay with another outcome stops the case", async t => {
  for (const [label, name] of [["registration", "registration"], ["replay", "registration replay"]]) {
    const result = `archive: candidate worker ${name} has another result`;
    for (const [edit, problem] of [
      [() => refusal(JSON.stringify({ error: UNAVAILABLE })), `archive: candidate worker ${name} failed`],
      [changed({ stdout: "private" }), `archive: candidate worker ${name} returned no JSON`],
      ...[{ generation: 2 }, { projectId: uuid(32) }, { workerId: "other" }, { name: "Other" }, { presetIds: [] }, { accountId: uuid(9) }, { replayed: true }]
        .map(fields => [() => ok({ ...REGISTERED, ...fields }), result]),
    ]) {
      const { message, labels } = await run(t, { [label]: edit });
      assert.deepEqual([message, labels.slice(-2)], [problem, [label, "stop broker"]]);
    }
  }
});

test("equal answers do not hide a registration that ran again, came early or reached the worker side", async t => {
  const problem = "archive: installations recorded other worker registrations";
  const recorded = name => (value, installations) => { installations[name].record(); return value; };
  assert.deepEqual(await failure(t, "replay", recorded("broker")), [problem, "verify worker again"]);
  assert.deepEqual(await failure(t, "withdrawal", recorded("broker")), [problem, "verify worker again"]);
  assert.deepEqual(await failure(t, "registration", recorded("worker")), [problem, "verify worker again"]);
  for (const name of ["broker", "worker"]) assert.deepEqual(await failure(t, `apply ${name}`, recorded(name)), [problem, "verify worker"]);
  const lost = (value, { broker }) => { broker.db.exec("DELETE FROM controller_audit_events"); return value; };
  assert.deepEqual(await failure(t, "replay", lost), [problem, "verify worker again"]);
});

test("only the event of a registration is counted", () => {
  const db = new Database(":memory:");
  db.exec("CREATE TABLE controller_audit_events(event_type TEXT); INSERT INTO controller_audit_events VALUES('remote.worker_saved'),('remote.worker_registered'),('remote.worker_registered');");
  assert.equal(registrationEvents(db), 2);
  db.close();
});
