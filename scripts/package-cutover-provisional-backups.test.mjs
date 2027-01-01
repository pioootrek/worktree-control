import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { appendFile, mkdir, mkdtemp, readdir, realpath, rename, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { expectedRegistry } from "./package-cutover-manifest.mjs";
import { checkBackups, copyRefused } from "./package-cutover-provisional-backups.mjs";
import { databaseContents } from "./package-cutover-return.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
const UUID = "00000000-0000-4000-8000-000000000000", PREFLIGHT = "a".repeat(64), PLAN = "b".repeat(64);
const ok = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const INVALID = { category: "conflict", status: 409, reason: "backup_invalid", retry: "none", effect: "not_started" };
const refusal = error => ({ status: 1, stdout: "", stderr: `Idempotency key: ${UUID}\n${JSON.stringify({ error })}\n` });

test("only the candidate's one answer for an invalid copy is that refusal", () => {
  const result = refusal(INVALID);
  assert.equal(copyRefused(result), true);
  for (const other of [{ status: 0 }, { status: 2 }, { stdout: "{}\n" }, { stderr: "" }, { stderr: "backup_invalid\n" }, { stderr: `${result.stderr}more\n` }]) assert.equal(copyRefused({ ...result, ...other }), false);
  for (const change of [{ reason: "backup_failed" }, { category: "unavailable" }, { status: 503 }, { retry: "retry" }, { effect: "unknown" }, { detail: "x" }]) assert.equal(copyRefused(refusal({ ...INVALID, ...change })), false);
  assert.equal(copyRefused({ status: 1, stdout: "", stderr: JSON.stringify({ error: INVALID, more: 1 }) }), false);
});

/** A private backup tree at `path`, as both packages write it. */
async function writeBackup(path, schemaVersion) {
  const bytes = `database ${schemaVersion}`;
  await mkdir(join(path, "attachments"), { recursive: true, mode: 0o700 });
  await writeFile(join(path, "state.sqlite3"), bytes);
  await writeFile(join(path, "manifest.json"), JSON.stringify({ formatVersion: 1, database: { file: "state.sqlite3", size: bytes.length, sha256: sha256(bytes), schemaVersion }, attachments: [] }));
  return path;
}

const RESTORED = { schema: 49, credentials: 2, active: 1, activeGrants: 1, token: { id: "t" }, quarantines: 0 };
const RESUMED = { schema: 64, credentials: 2, active: 0, activeGrants: 0, token: null, quarantines: 1, marker: [{ singleton: 1, state: "pending", plan_hash: null }] };
/** A database that answers the statements of the state reader only. */
const database = state => ({ prepare: sql => ({
  all: () => {
    if (sql.includes("FROM sqlite_master")) return state.marker ? [{ type: "table", name: "upgrade_marker", tbl_name: "upgrade_marker", sql: "" }] : [];
    return sql.includes("FROM schema_migrations") ? state.registry ?? expectedRegistry(state.schema) : state.marker;
  },
  get: () => {
    if (sql.includes("controller_settings")) return { text: state.policy ?? JSON.stringify({ mode: "token", generation: 1, token: state.token }) };
    if (sql.includes("controller_audit_events")) return { n: state.quarantines };
    if (sql.includes("knowledge_project_grants")) return { n: state.activeGrants };
    assert.match(sql, /principal_credentials/);
    return { n: sql.includes("WHERE") ? state.active : state.credentials };
  },
}) });

/**
 * Runs `checkBackups` with both packages in memory and real backup trees and plan files. `change[step]` alters the answer
 * of one step, or its files when it is a function; `restored` and `resumed` alter the database of the candidate's instance.
 */
async function run(t, { change = {}, restored = {}, resumed = {}, contents = {}, files = {}, pre = "pre-upgrade-v49", preSchema = 49, plan = {} } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-prov-back-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const preBackup = await writeBackup(join(root, "upgrade", `${pre}-${UUID}`), preSchema);
  const upgraded = { name: "upgraded" }, before = { catalogue: "49", tables: {} }, calls = [], instances = [];
  const held = { upgraded: "64", "own-64": "64", "restored-49": "49", ...contents };
  let state = { ...RESTORED, ...restored }, applied = false;
  const verified = { operationId: UUID, backupId: null, state: "verified", createdAt: "2027-01-01T00:00:00.000Z" };
  const answers = {
    "provisional upgraded backup create": async ([, , path]) => { await writeBackup(path, 64); return ok({ operationId: UUID, backupId: `backup-${UUID}`, state: "succeeded", error: null }); },
    "provisional own-64 backup restore": () => ok(verified),
    "candidate refused-64 backup restore": () => refusal(INVALID),
    "candidate restored-49 backup restore": () => ok(verified),
    "candidate restored-49 fence inspect": () => ok({ code: "security_fence_recovery_required", trusted: false, establishmentAllowed: false, schemaVersion: 49, preflight: PREFLIGHT, nextStep: "auth fence resume" }),
    "candidate restored-49 fence resume": args => {
      assert.deepEqual(args.slice(3), ["--expect", PREFLIGHT, "--mode", "token"]);
      state = { ...RESUMED, ...resumed };
      return ok({ code: "security_fence_current", trusted: true, establishmentAllowed: false, changed: true, quarantined: true, schemaVersion: 64, nextStep: "upgrade inspect" });
    },
    "candidate restored-49 upgrade inspect": async (_, instance) => {
      if (applied) return ok({ state: "current", nextStep: "none", schemaVersion: 64, target: 64, marker: "complete", appliedPlan: PLAN });
      const directory = join(instance.data, "state.sqlite3.upgrade");
      await mkdir(directory, { recursive: true });
      await writeFile(join(directory, "plan.json"), JSON.stringify({ payload: { source: 64, target: 64, steps: [], ...plan }, sha256: PLAN }));
      return ok({ state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: 64, target: 64, marker: "pending", appliedPlan: null, planHash: PLAN });
    },
    "candidate restored-49 upgrade apply": async args => {
      assert.deepEqual([args[2], args[3], args[4]], ["--expect", PLAN, "--backup-dir"]);
      applied = true;
      const backup = await writeBackup(join(args[5], `pre-upgrade-v64-${UUID}`), 64);
      return ok({ state: "current", alreadyApplied: false, planHash: PLAN, receipt: UUID, backup, planRemoved: true, schemaVersion: 64 });
    },
  };
  const ctx = {
    root,
    instance: async name => { const instance = { name, data: join(root, "instances", name, "data") }; await mkdir(instance.data, { recursive: true }); instances.push(instance); return instance; },
    run: async (pkg, instance, args) => {
      if (args[1] === "restore") assert.deepEqual(args.slice(3), ["--confirm", "replace-entire-installation"]);
      const verb = args[0] === "auth" ? args.slice(1, 3).join(" ") : args.slice(0, 2).join(" ");
      const step = `${pkg} ${instance.name} ${verb}`, name = applied && verb === "upgrade inspect" ? "confirmation" : step;
      calls.push(name);
      const answer = await answers[step](args, instance), altered = change[name];
      if (typeof altered === "function") return await altered({ args, instance, answer, root, preBackup }) ?? answer;
      return altered ? { ...answer, ...(altered.status ? altered : { stdout: JSON.stringify({ ...JSON.parse(answer.stdout), ...altered }) }) } : answer;
    },
    read: async (instance, query) => {
      if (query === databaseContents) return { catalogue: held[instance.name], tables: {} };
      assert.equal(instance.name, "restored-49");
      return query(database(state));
    },
    files: async instance => { assert.equal(instance.name, "refused-64"); return files; },
  };
  let value = null, message = null;
  try { value = await checkBackups(ctx, upgraded, preBackup, before); }
  catch (error) { ({ message } = error); assert.equal(safeFailure(error), message); }
  return { value, message, calls, instances, root };
}

test("the provisional copy is refused, and the released one is restored, resumed and upgraded", async t => {
  const { value, message, calls, instances, root } = await run(t);
  assert.equal(message, null);
  assert.deepEqual(calls, [
    "provisional upgraded backup create", "provisional own-64 backup restore", "candidate refused-64 backup restore", "candidate restored-49 backup restore",
    "candidate restored-49 fence inspect", "candidate restored-49 fence resume", "candidate restored-49 upgrade inspect", "candidate restored-49 upgrade apply", "confirmation",
  ]);
  assert.deepEqual(instances.map(({ name }) => name), ["own-64", "refused-64", "restored-49"]);
  assert.equal(value, instances[2]);
  // Each new backup has a private directory of its own below the root.
  assert.equal((await readdir(root)).filter(name => /^(?:provisional-)?backup-/.test(name)).length, 2);
});

test("another source than the backup of the provisional upgrade is refused before any command", async t => {
  for (const [options, expected] of [
    [{ pre: "pre-establishment-v49" }, "provisional upgrade backup has another origin"],
    [{ pre: "pre-upgrade-v64" }, "provisional upgrade backup has another origin"],
    [{ preSchema: 64 }, "backup tree has another format or schema"],
  ]) {
    const { message, calls } = await run(t, options);
    assert.equal(message, `archive: ${expected}`);
    assert.deepEqual(calls, []);
  }
});

test("the provisional copy must be sound for its own build and refused by the candidate without a file", async t => {
  const refused = "candidate refused-64 backup restore", accepted = "candidate did not refuse the provisional backup as an invalid copy";
  for (const [options, expected] of [
    [{ change: { "provisional upgraded backup create": { state: "failed", error: "backup_failed" } } }, "provisional backup did not succeed"],
    [{ change: { "provisional upgraded backup create": { status: 1 } } }, "provisional backup failed"],
    [{ change: { "provisional upgraded backup create": async ({ args }) => { await appendFile(join(args[2], "state.sqlite3"), "x"); } } }, "backup tree does not match its manifest"],
    [{ change: { "provisional own-64 backup restore": { status: 1 } } }, "provisional restore of its own backup failed"],
    [{ change: { "provisional own-64 backup restore": { state: "failed" } } }, "provisional restore of its own backup was not verified"],
    [{ contents: { "own-64": "other" } }, "provisional backup holds another database"],
    [{ change: { [refused]: () => ok({ state: "verified", backupId: null }) } }, accepted],
    [{ change: { [refused]: () => refusal({ ...INVALID, category: "unavailable", status: 503, reason: "backup_failed" }) } }, accepted],
    [{ files: { "data/state.sqlite3.restore-requests/a.json": "digest" } }, "refused restore left files"],
  ]) assert.equal((await run(t, options)).message, `archive: ${expected}`);
});

test("the released copy must come back whole and behind a fence", async t => {
  const restore = "candidate restored-49 backup restore", inspect = "candidate restored-49 fence inspect", unexpected = "restored fence is not in its expected state";
  for (const [options, expected] of [
    [{ change: { [restore]: { status: 1 } } }, "candidate restore of the released backup failed"],
    [{ change: { [restore]: { state: "requested" } } }, "candidate restore of the released backup was not verified"],
    [{ change: { [restore]: { backupId: "backup" } } }, "candidate restore of the released backup was not verified"],
    [{ contents: { "restored-49": "other" } }, "restored database differs from the one before the provisional upgrade"],
    [{ restored: { registry: expectedRegistry(64) } }, "restored backup registry differs from the frozen steps"],
    [{ restored: { active: 0 } }, "restored backup holds no credential to end"],
    [{ restored: { token: null } }, "restored backup holds no credential to end"],
    [{ restored: { policy: "secret" } }, "authentication policy is unreadable"],
    ...[{ trusted: true }, { code: "security_fence_current" }, { schemaVersion: 64 }, { establishmentAllowed: true }, { nextStep: "upgrade inspect" }, { preflight: "x" }]
      .map(altered => [{ change: { [inspect]: altered } }, unexpected]),
  ]) {
    const { message, calls } = await run(t, options);
    assert.equal(message, `archive: ${expected}`);
    assert.equal(calls.includes("candidate restored-49 fence resume"), false);
  }
});

test("the resume must quarantine the restored authority and leave the upgrade pending", async t => {
  const resume = "candidate restored-49 fence resume", kept = "resume left an old credential or grant";
  const provisional = expectedRegistry(64).map(row => row.version === 50 ? { ...row, checksum: "d".repeat(64) } : row);
  for (const [options, expected] of [
    [{ change: { [resume]: { quarantined: false } } }, "restored fence was not resumed"],
    [{ change: { [resume]: { schemaVersion: 49 } } }, "restored fence was not resumed"],
    [{ resumed: { registry: provisional } }, "resumed backup registry differs from the frozen steps"],
    [{ resumed: { marker: [{ singleton: 1, state: "complete", plan_hash: null }] } }, "resumed backup has no pending upgrade"],
    ...[{ active: 1 }, { activeGrants: 1 }, { credentials: 1 }, { token: { id: "t" } }, { quarantines: 0 }].map(resumed => [{ resumed }, kept]),
  ]) assert.equal((await run(t, options)).message, `archive: ${expected}`);
});

test("the pending plan must hold no step, be applied as it is and leave one private backup", async t => {
  const inspect = "candidate restored-49 upgrade inspect", apply = "candidate restored-49 upgrade apply", misplaced = "pending upgrade backup is not in its directory";
  for (const [options, expected] of [
    [{ change: { [inspect]: { state: "current" } } }, "candidate proposed no pending upgrade"],
    [{ change: { [inspect]: { marker: "absent" } } }, "candidate proposed no pending upgrade"],
    [{ change: { [inspect]: { planHash: "c".repeat(64) } } }, "pending plan file is another plan"],
    [{ change: { [inspect]: ({ instance }) => rm(join(instance.data, "state.sqlite3.upgrade"), { recursive: true }) } }, "pending plan file is unreadable"],
    [{ plan: { source: 49 } }, "pending plan file is another plan"],
    [{ plan: { steps: [{ version: 50 }] } }, "pending plan holds a schema step"],
    [{ change: { [apply]: { alreadyApplied: true } } }, "candidate did not apply the pending plan"],
    [{ change: { [apply]: { planRemoved: false } } }, "candidate did not apply the pending plan"],
    [{ change: { [apply]: { backup: null } } }, misplaced],
    [{ change: { [apply]: ({ args }) => writeFile(join(args[5], "other"), "") } }, misplaced],
    [{ change: { [apply]: async ({ answer }) => {
      const { backup } = JSON.parse(answer.stdout), moved = join(dirname(backup), `pre-upgrade-v49-${UUID}`);
      await rename(backup, moved);
      return ok({ ...JSON.parse(answer.stdout), backup: moved });
    } } }, misplaced],
    [{ change: { confirmation: { state: "upgrade_needed" } } }, "candidate database is not current"],
  ]) assert.equal((await run(t, options)).message, `archive: ${expected}`);
});

test("a command that changes either backup is found at the end", async t => {
  const provisional = async ({ root }) => {
    const directory = (await readdir(root)).find(name => name.startsWith("provisional-backup-"));
    await writeFile(join(root, directory, "copy", "later"), "");
  };
  const released = ({ preBackup }) => appendFile(join(preBackup, "manifest.json"), " ");
  for (const confirmation of [provisional, released]) assert.equal((await run(t, { change: { confirmation } })).message, "archive: a restore changed its backup");
});
