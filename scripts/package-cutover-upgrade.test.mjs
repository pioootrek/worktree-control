import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { transitionSteps } from "./package-cutover-manifest.mjs";
import { upgrade } from "./package-cutover-upgrade.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const PREFLIGHT = "a".repeat(64), UUID = "00000000-0000-4000-8000-000000000000";
const fence = (code, trusted, establishmentAllowed, schemaVersion, nextStep) => ({ code: `security_fence_${code}`, trusted, establishmentAllowed, schemaVersion, nextStep, preflight: PREFLIGHT });
const ABSENT = fence("establishment_required", false, true, 28, "auth fence establish"), CURRENT = fence("current", true, false, 49, "upgrade inspect");

/** JSON with the keys of every object in order, as a plan is hashed. */
const canonical = value => JSON.stringify(value, (_, each) => each !== null && typeof each === "object" && !Array.isArray(each)
  ? Object.fromEntries(Object.entries(each).sort(([a], [b]) => a < b ? -1 : 1)) : each);

const MAPPING = { accept: { registrationId: "id-alpha", projectId: "id-rich" }, create: "id-beta" };
const NEW = { "id-alpha": "10000000-0000-4000-8000-000000000000", "id-beta": "20000000-0000-4000-8000-000000000000" };
/** What the candidate proposes for two registrations, of which only alpha has a link, when it accepts `links`. */
function proposal(links) {
  const accepted = new Map(links.map(each => [each.registrationId, each.projectId]));
  const registrations = Object.keys(NEW).map(id => ({
    id, name: `synthetic ${id}`, nomination: null,
    outcome: accepted.has(id) ? { projectId: accepted.get(id), basis: "accepted_link", created: false, existing: true } : { projectId: NEW[id], basis: "created_project", created: true, existing: false },
    link: id === "id-alpha" ? { projectId: "id-rich", accepted: accepted.has(id), lastChange: null } : null,
  }));
  const created = registrations.filter(row => row.outcome.created), joined = registrations.filter(row => !row.outcome.created);
  return {
    decisions: { mapping: { links, bindings: [], isolate: { registrations: [], remoteIdentities: [] } }, authority: {}, authentication: {} },
    review: { mapping: {
      registrations, remoteIdentities: [], untouchedProjects: 3 - joined.length,
      projects: joined.map(row => ({ id: row.outcome.projectId, registrations: [{ id: row.id, plan: true, journal: false, present: true }], remoteIdentities: [] })),
      newProjects: created.map(row => ({ id: row.outcome.projectId, name: row.name, createdFor: { kind: "registration", id: row.id }, registrations: [row.id], remoteIdentities: [] })),
    } },
    acts: [
      ...created.map(row => ({ kind: "create_project", payload: { projectId: row.outcome.projectId, name: row.name } })),
      ...registrations.map(row => ({ kind: "attach_registration", payload: { registrationId: row.id, projectId: row.outcome.projectId, basis: row.outcome.basis } })),
      { kind: "grant_admin", payload: {} },
    ],
  };
}

/** The backup tree the candidate writes, in `directory`. */
async function writeBackup(directory, kind, schemaVersion) {
  const path = join(directory, `${kind}-v${schemaVersion}-${UUID}`), bytes = `database ${kind}`;
  await mkdir(path, { mode: 0o700 });
  await writeFile(join(path, "state.sqlite3"), bytes);
  await writeFile(join(path, "manifest.json"), JSON.stringify({ formatVersion: 1, database: { file: "state.sqlite3", size: bytes.length, sha256: sha256(bytes), schemaVersion } }));
  return path;
}

/**
 * Runs `upgrade` against a stand-in for the runtime and the installed candidate, which answers as the real one and
 * writes a real plan file and real backup trees. `change(name, answer, context)` may alter one answer or its files.
 * With `mapping` the stand-in proposes what the decisions file says; `edit` may alter that before the plan is written.
 * `verify` is passed on as the case's own plan check.
 */
async function run(t, source, change = () => {}, prepare = () => {}, { mapping, edit = () => {}, verify } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-up-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instance = { name: "case", data: join(root, "instances", "case", "data") };
  await mkdir(instance.data, { recursive: true, mode: 0o700 });
  await writeFile(join(instance.data, "state.sqlite3"), "");
  const plan = join(instance.data, "state.sqlite3.upgrade", "plan.json"), calls = [];
  let schema = source, planHash = null, finished = false;
  const answers = {
    "auth fence inspect": async () => source === 28 ? { ...ABSENT } : { ...CURRENT },
    "auth fence establish": async directory => {
      schema = 64;
      return { ...CURRENT, schemaVersion: 64, changed: true, quarantined: false, backup: await writeBackup(directory, "pre-establishment", 28) };
    },
    "upgrade inspect": async (_, args) => {
      if (finished) return { state: "current", nextStep: "none", schemaVersion: 64, target: 64, marker: "complete", appliedPlan: planHash };
      const payload = { format: 2, kind: "worktree-control/upgrade-plan", source: schema, steps: transitionSteps(schema).map(({ checksum, name, version }) => ({ checksum, name, version })), target: 64 };
      const flag = args.indexOf("--decisions"), proposed = flag < 0 ? null : proposal(JSON.parse(await readFile(args[flag + 1], "utf8")).links);
      if (proposed) { edit(proposed); Object.assign(payload, proposed); }
      planHash = sha256(canonical(payload));
      await mkdir(dirname(plan), { mode: 0o700 });
      await writeFile(plan, JSON.stringify({ payload, sha256: planHash }));
      return { state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: schema, target: 64, marker: source === 28 ? "pending" : "absent", appliedPlan: null, planHash,
        ...(proposed ? { decisions: proposed.decisions, acts: ["One line for the operator."], review: proposed.review } : {}) };
    },
    "upgrade apply": async directory => {
      const backup = await writeBackup(directory, "pre-upgrade", schema);
      await rm(plan);
      finished = true;
      return { state: "current", alreadyApplied: false, planHash, backup, planRemoved: true, schemaVersion: 64 };
    },
  };
  const ctx = { root, run: async (pkg, target, args) => {
    assert.equal(pkg, "candidate");
    assert.equal(target, instance);
    const flag = args.findIndex(arg => arg.startsWith("--")), command = args.slice(0, flag < 0 ? undefined : flag).join(" ");
    calls.push(args);
    const directory = args[args.indexOf("--backup-dir") + 1], answer = await answers[command](directory, args);
    const replaced = await change(finished && command === "upgrade inspect" ? "confirmation" : command, answer, { plan, directory, root });
    return replaced ?? { status: 0, stdout: JSON.stringify(answer), stderr: "" };
  } };
  await prepare(ctx, instance);
  let value = null, message = null;
  try { value = await (mapping === undefined && verify === undefined ? upgrade(ctx, instance, source) : upgrade(ctx, instance, source, mapping ?? null, verify)); }
  catch (error) { ({ message } = error); assert.equal(safeFailure(error), message); }
  return { value, message, calls, root, instance };
}
const failure = async (...args) => (await run(...args)).message;

test("schema 49 needs no establishment and gets the 15 frozen steps", async t => {
  const { value, message, calls, root, instance } = await run(t, 49);
  assert.equal(message, null);
  assert.deepEqual(Object.keys(value).sort(), ["applyMs", "backup", "establishmentBackup"]);
  assert.equal(value.establishmentBackup, null);
  assert.ok(Number.isSafeInteger(value.applyMs) && value.applyMs >= 0);
  assert.deepEqual(calls.map(args => args.slice(0, args[0] === "auth" ? 3 : 2).join(" ")), ["auth fence inspect", "upgrade inspect", "upgrade apply", "upgrade inspect"]);
  assert.equal(dirname(dirname(value.backup)), root);
  assert.ok(relative(instance.data, value.backup).startsWith(".."));
  assert.deepEqual((await readdir(value.backup)).sort(), ["manifest.json", "state.sqlite3"]);
});

test("schema 28 is established first, then upgraded without steps, with a directory for each backup", async t => {
  const { value, message, calls } = await run(t, 28);
  assert.equal(message, null);
  assert.match(value.establishmentBackup, /\/pre-establishment-v28-[0-9a-f-]{36}$/);
  assert.match(value.backup, /\/pre-upgrade-v64-[0-9a-f-]{36}$/);
  assert.notEqual(dirname(value.establishmentBackup), dirname(value.backup));
  assert.deepEqual(calls[1].slice(0, 5), ["auth", "fence", "establish", "--expect", PREFLIGHT]);
});

test("without a mapping no decision is written or passed", async t => {
  for (const source of [28, 49]) {
    const { message, calls, root } = await run(t, source);
    assert.equal(message, null);
    assert.ok(!calls.flat().includes("--decisions"));
    assert.ok(!(await readdir(root)).some(name => name.startsWith("decisions-")));
  }
});

test("one accepted link reaches the inspection alone, in a private file outside the instance", async t => {
  for (const source of [28, 49]) {
    const { value, message, calls, root, instance } = await run(t, source, undefined, undefined, { mapping: MAPPING });
    assert.equal(message, null);
    assert.deepEqual(Object.keys(value).sort(), ["applyMs", "backup", "createdProject", "establishmentBackup"]);
    assert.equal(value.createdProject, NEW["id-beta"]);
    const [passed, ...others] = calls.filter(args => args.includes("--decisions"));
    assert.equal(others.length, 0);
    assert.deepEqual(passed.slice(0, 3), ["upgrade", "inspect", "--decisions"]);
    assert.equal(passed.length, 4);
    // The proposal, and not the confirmation after the apply.
    assert.equal(calls.indexOf(passed), calls.length - 3);
    const [, , , file] = passed, stat = await lstat(file), directory = await lstat(dirname(file));
    assert.ok(stat.isFile());
    assert.equal(stat.mode & 0o777, 0o600);
    assert.equal(directory.mode & 0o777, 0o700);
    assert.equal(dirname(dirname(file)), root);
    assert.ok(relative(instance.data, file).startsWith(".."));
    assert.deepEqual(JSON.parse(await readFile(file, "utf8")), { links: [{ registrationId: "id-alpha", projectId: "id-rich" }] });
  }
});

test("a mapping without its link or its other registration is refused before any command", async t => {
  for (const mapping of [{}, { accept: MAPPING.accept }, { create: "id-beta" }, { accept: { registrationId: "id-alpha" }, create: "id-beta" },
    { accept: { registrationId: "id-alpha", projectId: "" }, create: "id-beta" }, { accept: MAPPING.accept, create: "id-alpha" }]) {
    const { message, calls } = await run(t, 49, undefined, undefined, { mapping });
    assert.equal(message, "archive: upgrade mapping is not one link and one new project");
    assert.equal(calls.length, 0);
  }
});

test("a plan that ignores the decision or decides anything else is never applied", async t => {
  const normalized = "archive: candidate normalized another mapping decision", subjects = "archive: candidate review maps other subjects";
  const unaccepted = "archive: candidate review does not accept the link", uncreated = "archive: candidate review creates no project for the other registration";
  const created = "archive: candidate review creates other projects", joined = "archive: candidate review joins other projects", acts = "archive: candidate plan has other mapping acts";
  const review = edit => proposed => edit(proposed.review.mapping), act = (kind, id) => proposed => proposed.acts.find(each => each.kind === kind && (id === undefined || each.payload.registrationId === id));
  const link = "attach_registration";
  for (const [edit, message] of [
    // The whole decision ignored: two projects would be created.
    [proposed => Object.assign(proposed, proposal([])), normalized],
    [proposed => { proposed.decisions.mapping.links[0].projectId = "id-gone"; }, normalized],
    [proposed => { proposed.decisions.mapping.links.push({ registrationId: "id-beta", projectId: "id-gone" }); }, normalized],
    [proposed => { proposed.decisions.mapping.isolate.registrations.push("id-beta"); }, normalized],
    [proposed => { delete proposed.decisions; }, normalized],
    [proposed => { proposed.decisions.authentication.convertLegacyTo = "token"; }, "archive: candidate normalized a decision nobody made"],
    // Recorded, but without its effect.
    [proposed => { proposed.review = proposal([]).review; }, unaccepted],
    [review(({ registrations }) => { registrations[0].link.accepted = false; }), unaccepted],
    [review(({ registrations }) => { registrations[0].outcome.projectId = "id-gone"; }), unaccepted],
    [review(mapping => { delete mapping.newProjects; }), "archive: candidate mapping review is unreadable"],
    [review(({ registrations }) => { registrations.push({ ...registrations[1], id: "id-other" }); }), subjects],
    [review(({ registrations }) => registrations.pop()), subjects],
    [review(({ remoteIdentities }) => { remoteIdentities.push({ id: "id-remote" }); }), subjects],
    [review(({ registrations }) => { registrations[1].outcome = { projectId: "id-gone", basis: "accepted_link", created: false, existing: true }; }), uncreated],
    [review(({ registrations }) => { registrations[1].link = { projectId: "id-gone", accepted: false }; }), uncreated],
    [review(({ newProjects }) => { newProjects.push({ ...newProjects[0], id: UUID }); }), created],
    [review(({ newProjects }) => { newProjects[0].registrations.unshift("id-alpha"); }), created],
    [review(({ projects }) => { projects[0].registrations.push({ id: "id-beta", plan: true, journal: false, present: true }); }), joined],
    [review(({ projects }) => { projects.push({ ...projects[0], id: "id-gone" }); }), joined],
    // Reviewed as decided, but the plan would do something else.
    [proposed => { act(link, "id-alpha")(proposed).payload.projectId = "id-gone"; }, acts],
    [proposed => { act(link, "id-alpha")(proposed).payload.basis = "created_project"; }, acts],
    [proposed => { act(link, "id-beta")(proposed).payload.projectId = "id-rich"; }, acts],
    [proposed => { proposed.acts.unshift(act("create_project")(proposed)); }, acts],
    [proposed => { proposed.acts.push({ kind: "map_remote_identity", payload: { remoteIdentityId: "id-remote", projectId: "id-rich", basis: "accepted_binding" } }); }, acts],
    [proposed => { proposed.acts = proposal([]).acts; }, acts],
  ]) {
    const result = await run(t, 49, undefined, undefined, { mapping: MAPPING, edit });
    assert.equal(result.message, message);
    assert.equal(result.calls.length, 2);
  }
  // The printed review is what the operator reads, the stored one is what apply runs.
  const printed = (name, answer) => { if (name === "upgrade inspect") answer.review = proposal([]).review; };
  const result = await run(t, 49, printed, undefined, { mapping: MAPPING });
  assert.equal(result.message, "archive: candidate plan file holds another review");
  assert.equal(result.calls.length, 2);
});

test("a case checks the printed and the stored plan once, before the apply and its backup directory", async t => {
  for (const [source, mapping] of [[28, undefined], [49, undefined], [49, MAPPING]]) {
    const seen = [];
    let context;
    const inspected = (name, _, each) => { if (name === "upgrade inspect") context = each; };
    const verify = async (plan, payload) => {
      // A pending check holds the apply back, so the plan file is still there.
      await new Promise(accept => setImmediate(accept));
      const stored = JSON.parse(await readFile(context.plan, "utf8")), backups = (await readdir(context.root)).filter(name => name.startsWith("backup-"));
      seen.push({ plan, payload, stored, backups: backups.length });
    };
    const { value, message, calls } = await run(t, source, inspected, undefined, { mapping, verify });
    assert.equal(message, null);
    assert.deepEqual(Object.keys(value).sort(), ["applyMs", "backup", ...(mapping ? ["createdProject"] : []), "establishmentBackup"]);
    assert.equal(seen.length, 1);
    const [{ plan, payload, stored, backups }] = seen;
    assert.equal(plan.state, "upgrade_needed");
    assert.equal(plan.planHash, stored.sha256);
    assert.deepEqual(payload, stored.payload);
    // From 28 only the establishment has made its own.
    assert.equal(backups, source === 28 ? 1 : 0);
    assert.deepEqual(calls.at(-2).slice(0, 4), ["upgrade", "apply", "--expect", plan.planHash]);
  }
});

test("a plan the case refuses is never applied, and the case sees no plan refused before", async t => {
  const refused = "archive: synthetic case refuses the plan";
  for (const mapping of [undefined, MAPPING]) {
    for (const verify of [() => { throw new Error(refused); }, () => Promise.reject(new Error(refused))]) {
      const { value, message, calls, root } = await run(t, 49, undefined, undefined, { mapping, verify });
      assert.equal(value, null);
      assert.equal(message, refused);
      assert.equal(calls.length, 2);
      assert.ok(!(await readdir(root)).some(name => name.startsWith("backup-")));
    }
  }
  let asked = 0;
  const verify = () => { asked += 1; };
  const missing = (name, _, { plan }) => name === "upgrade inspect" ? rm(plan) : undefined;
  assert.equal(await failure(t, 49, missing, undefined, { verify }), "archive: candidate plan file is unreadable");
  const edit = proposed => Object.assign(proposed, proposal([]));
  assert.equal(await failure(t, 49, undefined, undefined, { mapping: MAPPING, edit, verify }), "archive: candidate normalized another mapping decision");
  assert.equal(asked, 0);
});

test("a decision the candidate refuses ends the upgrade without its output", async t => {
  const refused = name => name === "upgrade inspect" ? { status: 1, stdout: "", stderr: "id-alpha" } : undefined;
  const { message, calls } = await run(t, 28, refused, undefined, { mapping: MAPPING });
  assert.equal(message, "archive: candidate upgrade inspection failed");
  assert.equal(calls.length, 3);
});

test("another source, fence or schema stops before anything is written", async t => {
  assert.equal(await failure(t, 50), "archive: unsupported upgrade source schema");
  const altered = fields => (name, answer) => { if (name === "auth fence inspect") Object.assign(answer, fields); };
  for (const [source, fields, message] of [
    [28, CURRENT, "archive: source database has another schema"],
    [28, { ...CURRENT, schemaVersion: 28 }, "archive: source fence is not in its expected state"],
    [49, { ...ABSENT, schemaVersion: 49 }, "archive: source fence is not in its expected state"],
    [49, { code: "security_fence_recovery_required", trusted: false }, "archive: source fence is not in its expected state"],
    [28, { nextStep: "migrate the principal" }, "archive: source fence is not in its expected state"],
  ]) {
    const result = await run(t, source, altered(fields));
    assert.equal(result.message, message);
    assert.equal(result.calls.length, 1);
  }
});

test("an instance outside the private root, linked or without a database is refused before any command", async t => {
  const outside = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-out-")));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await writeFile(join(outside, "state.sqlite3"), "");
  const unsafe = "archive: upgrade instance is not below the private root";
  for (const [prepare, message] of [
    [(_, instance) => { instance.data = outside; }, unsafe],
    [(ctx, instance) => { instance.data = ctx.root; }, unsafe],
    [async (ctx, instance) => { instance.data = join(ctx.root, "link"); await symlink(outside, instance.data); }, unsafe],
    [(_, instance) => rm(join(instance.data, "state.sqlite3")), "archive: upgrade instance has no database"],
    [async (_, instance) => { const path = join(instance.data, "state.sqlite3"); await rm(path); await symlink(join(outside, "state.sqlite3"), path); }, "archive: upgrade instance has no database"],
  ]) {
    const result = await run(t, 49, undefined, prepare);
    assert.equal(result.message, message);
    assert.equal(result.calls.length, 0);
  }
});

test("a plan with other steps, another source or other content is never applied", async t => {
  const rewritten = (edit, rehash = true) => async (name, answer, { plan }) => {
    if (name !== "upgrade inspect") return;
    const steps = transitionSteps(49).map(({ checksum, name: step, version }) => ({ checksum, name: step, version }));
    const payload = { format: 2, kind: "worktree-control/upgrade-plan", source: 49, steps, target: 64 };
    edit(payload);
    if (rehash) answer.planHash = sha256(JSON.stringify(payload));
    await writeFile(plan, JSON.stringify({ payload, sha256: answer.planHash }));
  };
  for (const [change, message] of [
    [rewritten(payload => payload.steps.pop()), "archive: candidate plan has other steps"],
    [rewritten(payload => { payload.steps[0].checksum = "0".repeat(64); }), "archive: candidate plan has other steps"],
    [rewritten(payload => { payload.source = 64; }), "archive: candidate plan has another source or target"],
    [rewritten(payload => { payload.format = 1; }), "archive: candidate plan has another format"],
    [rewritten(payload => payload.steps.pop(), false), "archive: candidate plan file is another plan"],
    [(name, _, { plan }) => name === "upgrade inspect" ? rm(plan) : undefined, "archive: candidate plan file is unreadable"],
  ]) {
    const result = await run(t, 49, change);
    assert.equal(result.message, message);
    assert.equal(result.calls.length, 2);
  }
});

test("a proposal with another state, schema or marker is never applied", async t => {
  const altered = fields => (name, answer) => { if (name === "upgrade inspect") Object.assign(answer, fields); };
  assert.equal(await failure(t, 49, altered({ state: "current" })), "archive: candidate proposed no upgrade");
  assert.equal(await failure(t, 49, altered({ planHash: undefined })), "archive: candidate proposed no upgrade");
  assert.equal(await failure(t, 28, altered({ schemaVersion: 28 })), "archive: candidate proposal has another source or target");
  assert.equal(await failure(t, 49, altered({ target: 63 })), "archive: candidate proposal has another source or target");
  assert.equal(await failure(t, 49, altered({ marker: "pending" })), "archive: candidate proposal has another marker");
});

test("a backup must be the candidate's own, alone in the given directory", async t => {
  const applied = action => async (name, answer, context) => { if (name === "upgrade apply") await action(answer, context); };
  const misplaced = "archive: candidate pre-upgrade backup is not in its directory", unmatched = "archive: candidate pre-upgrade backup does not match its manifest";
  for (const [action, message] of [
    [answer => { answer.backup = null; }, misplaced],
    [(answer, { root }) => { answer.backup = join(root, `pre-upgrade-v49-${UUID}`); }, misplaced],
    [answer => { answer.backup = answer.backup.replace("-v49-", "-v64-"); }, misplaced],
    [answer => chmod(answer.backup, 0o755), misplaced],
    [async (answer, { root }) => { await rm(answer.backup, { recursive: true }); await symlink(root, answer.backup); }, misplaced],
    [(_, { directory }) => writeFile(join(directory, "other"), ""), "archive: candidate left other entries beside its pre-upgrade backup"],
    [answer => writeFile(join(answer.backup, "state.sqlite3"), "database pre-UPGRADE"), unmatched],
    [answer => rm(join(answer.backup, "manifest.json")), unmatched],
  ]) assert.equal(await failure(t, 49, applied(action)), message);
  assert.equal(await failure(t, 28, (name, answer) => { if (name === "auth fence establish") answer.backup = null; }), "archive: candidate pre-establishment backup is not in its directory");
});

test("an establishment or apply with another outcome, or an unconfirmed upgrade, fails", async t => {
  const altered = (command, fields) => (name, answer) => { if (name === command) Object.assign(answer, fields); };
  assert.equal(await failure(t, 28, altered("auth fence establish", { quarantined: true })), "archive: candidate fence is not trusted");
  assert.equal(await failure(t, 28, altered("auth fence establish", { schemaVersion: 49 })), "archive: candidate establishment has another outcome");
  assert.equal(await failure(t, 49, altered("upgrade apply", { alreadyApplied: true })), "archive: candidate did not apply the plan");
  assert.equal(await failure(t, 49, altered("upgrade apply", { schemaVersion: 63 })), "archive: candidate applied another schema");
  assert.equal(await failure(t, 49, altered("upgrade apply", { planRemoved: false })), "archive: candidate left the applied plan");
  assert.equal(await failure(t, 49, altered("confirmation", { state: "upgrade_needed" })), "archive: candidate database is not current");
  assert.equal(await failure(t, 49, altered("confirmation", { appliedPlan: null })), "archive: current database records another plan");
});

test("a failed or unreadable command is reported without its output", async t => {
  const secret = "/private/secret-token";
  const answered = (command, result) => name => name === command ? result : undefined;
  assert.equal(await failure(t, 49, answered("upgrade apply", { status: 1, stdout: secret, stderr: secret })), "archive: candidate upgrade failed");
  assert.equal(await failure(t, 49, answered("auth fence inspect", { status: 0, stdout: secret, stderr: "" })), "archive: candidate fence inspection returned no JSON");
  assert.equal(await failure(t, 49, answered("upgrade inspect", { status: 0, stdout: "null", stderr: "" })), "archive: candidate upgrade inspection returned no JSON");
});
