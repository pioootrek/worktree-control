import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { chmod, cp, link, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { basename, dirname, join, relative } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { repairProject } from "./package-cutover-project-ids.mjs";

// The checkout's own driver, as in the runtime's test: the queries under test run on a real database in memory.
const Database = createRequire(import.meta.url)("better-sqlite3");

const sha256 = value => createHash("sha256").update(value).digest("hex");
const OLD = "_synthetic-old", NEW = "repaired-project", UUID = "00000000-0000-4000-8000-000000000000", PLAN_HASH = "a".repeat(64), PREFLIGHT = "b".repeat(64), DIGEST = "c".repeat(64), EPOCH = "d".repeat(64);
const FENCE = "security_fence_recovery_required: Use protected offline auth fence inspect, then establish or resume with its current preflight. Preserve recovery evidence.";
const RESTORE = "Restore recovery stopped: invalid or corrupt journal. Preserve the database, attachments and its .restore directory; recover an isolated copy with a compatible release before retrying.";
const NONE = { schedules: 0, executions: 0, mutations: 0 }, ONE = { schedules: 1, executions: 0, mutations: 1 };
const BY_PROJECT = ["project_grants", "role_bindings", "threads", "replies", "tasks", "relations", "memories", "attachments", "idempotency", "import_sources"].map(name => `knowledge_${name}`);

/** The columns the repair reads, with one project under the invalid ID beside a valid one. */
function seededDatabase() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE knowledge_projects(id TEXT, name TEXT, status TEXT, revision INTEGER, created_at TEXT, updated_at TEXT);
    CREATE TABLE knowledge_history(id INTEGER PRIMARY KEY, project_id TEXT, record_kind TEXT, record_id TEXT, previous_json TEXT);
    CREATE TABLE knowledge_project_runtime_links(knowledge_project_id TEXT);
    CREATE TABLE knowledge_import_batches(target_project_id TEXT);
    CREATE TABLE controller_settings(key TEXT, value_json TEXT);
    CREATE TABLE controller_audit_events(id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT, details_json TEXT);
    CREATE TABLE security_checkpoint(singleton INTEGER PRIMARY KEY, installation TEXT, epoch TEXT);
    CREATE TABLE projects(id TEXT, name TEXT);
    ${BY_PROJECT.map(table => `CREATE TABLE ${table}(project_id TEXT, note TEXT);`).join("")}
    INSERT INTO knowledge_projects VALUES('${OLD}','Old','active',2,'t1','t2'),('valid','Valid','active',1,'t1','t1');
    INSERT INTO knowledge_threads VALUES('${OLD}','one'),('valid','two');
    INSERT INTO knowledge_attachments VALUES('${OLD}','one'),('${OLD}','two');
    INSERT INTO knowledge_project_grants VALUES('${OLD}','owner'),('valid','owner');
    INSERT INTO knowledge_project_runtime_links VALUES('${OLD}');
    INSERT INTO controller_settings VALUES('authentication','{}');
    INSERT INTO controller_audit_events(event_type,details_json) VALUES('other','{}');
    INSERT INTO security_checkpoint VALUES(1,'${DIGEST}','${EPOCH}');
    INSERT INTO projects VALUES('registration','Registration');`);
  const history = db.prepare("INSERT INTO knowledge_history(project_id,record_kind,record_id,previous_json) VALUES(?,?,?,?)");
  history.run(OLD, "project", OLD, null);
  history.run(OLD, "project", OLD, JSON.stringify({ id: OLD, name: "Older" }));
  // The same characters as the ID of a record, in a title and in a name are no reference to the project.
  history.run(OLD, "thread", OLD, JSON.stringify({ id: OLD, projectId: OLD, title: OLD }));
  history.run("valid", "project", "valid", JSON.stringify({ id: "valid", name: OLD }));
  return db;
}
/** What the candidate counts for the rows above, by hand. */
const ROWS = { "knowledge_project_grants.project_id": 1, "knowledge_project_runtime_links.knowledge_project_id": 1, "knowledge_threads.project_id": 1, "knowledge_attachments.project_id": 2,
  "knowledge_history.project_id": 3, "knowledge_history.record_id": 2, "knowledge_history.previous_json": 2 };

/** The rewrite and its evidence, as the candidate commits them. */
function rewrite(db) {
  for (const table of [...BY_PROJECT, "knowledge_history"]) db.prepare(`UPDATE ${table} SET project_id=? WHERE project_id=?`).run(NEW, OLD);
  db.prepare("UPDATE knowledge_history SET record_id=? WHERE record_kind='project' AND record_id=?").run(NEW, OLD);
  db.prepare("UPDATE knowledge_history SET previous_json=json_set(previous_json,'$.id',?) WHERE record_kind='project' AND json_extract(previous_json,'$.id')=?").run(NEW, OLD);
  db.prepare("UPDATE knowledge_history SET previous_json=json_set(previous_json,'$.projectId',?) WHERE json_extract(previous_json,'$.projectId')=?").run(NEW, OLD);
  db.prepare("UPDATE knowledge_project_runtime_links SET knowledge_project_id=?").run(NEW);
  db.prepare("UPDATE knowledge_projects SET id=? WHERE id=?").run(NEW, OLD);
  db.prepare("UPDATE security_checkpoint SET epoch=?").run("e".repeat(64));
  const event = db.prepare("INSERT INTO controller_audit_events(event_type,details_json) VALUES(?,?)"), run = { format: 1, plan: PLAN_HASH, receipt: UUID };
  const first = event.run("knowledge.project_id_repair_evidence", JSON.stringify({ ...run, chunk: 0, entries: [["project", OLD, NEW]] })).lastInsertRowid;
  const last = event.run("knowledge.project_ids_repair_applied", JSON.stringify({ ...run, schema: 49, chunks: 1, digest: DIGEST })).lastInsertRowid;
  db.prepare("INSERT INTO controller_settings VALUES('project_id_repair',?)").run(JSON.stringify({ ...run, schema: 49, mappings: 1, sources: 0, results: 0, events: { first, last }, digest: DIGEST }));
}

/**
 * Runs `repairProject` against a stand-in for the runtime and the installed candidate, which answers as the real one,
 * with real files and a real database. `change(name, answer, context)` may alter one answer or what the command left, or
 * return another result. `prepare(context)` may alter the instance first, and `cloned(paths)` its copy before the probe.
 * Without a ledger the instance is a restored one, so it holds a restore journal and the receipt of its request.
 * `probe` replaces the refusal of 0.2.0.
 */
async function run(t, { hasLedger = true, change = () => {}, prepare = () => {}, cloned = () => {}, oldId = OLD, variant = hasLedger, probe = null } = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-cut-ids-"))), base = join(root, "instances", "case"), data = join(base, "data"), db = seededDatabase();
  t.after(async () => { db.close(); await rm(root, { recursive: true, force: true }); });
  const instance = { name: "case", data }, copyBase = join(root, "instances", "copy"), copy = { name: "copy", data: join(copyBase, "data") };
  const journalIn = target => join(target.data, "state.sqlite3.restore", "journal.json"), database = join(data, "state.sqlite3");
  const at = { database, journal: journalIn(instance), request: `${database}.restore-requests/${DIGEST}.json`, plan: `${database}.project-ids/plan.json`, witness: `${database}.security/witness.json`, ledgers: `${database}.backup-operations`, ledger: `${database}.backup-operations/user-schedules.json` };
  const put = async (path, content) => { await mkdir(dirname(path), { recursive: true, mode: 0o700 }); await writeFile(path, content, { mode: 0o600 }); };
  const witness = fields => put(at.witness, JSON.stringify({ payload: { format: 1, state: "confirmed", ...fields }, sha256: DIGEST }));
  const context = { root, db, instance, at, put, witness }, calls = [], clones = [], probes = [];
  await put(database, "database before");
  await witness({});
  if (hasLedger) await put(at.ledger, "synthetic ledger");
  else {
    await put(at.journal, JSON.stringify({ payload: { databasePath: database, state: "verified" }, sha256: DIGEST }));
    await put(join(dirname(at.journal), "new", "manifest.json"), "{}");
    await put(at.request, JSON.stringify({ payload: { formatVersion: 1, operationId: UUID, state: "verified" }, sha256: DIGEST }));
  }
  await prepare(context);

  const projectIds = { grammar: "g", count: 1, limit: 100, truncated: false, projects: [{ id: OLD, status: "active" }], notice: "n" };
  const file = async name => {
    const bytes = name === "user-schedules.json" ? await readFile(at.ledger).catch(() => null) : null;
    return bytes ? { name, present: true, format: 2, bytes: bytes.length, sha256: sha256(bytes), references: ONE } : { name, present: false, format: null, bytes: 0, sha256: null, references: NONE };
  };
  const answers = {
    "upgrade inspect": async () => ({ state: "upgrade_needed", nextStep: "project-ids inspect", schemaVersion: 49, target: 64, preflight: PREFLIGHT, marker: "absent", appliedPlan: null, projectIds }),
    "upgrade apply": async () => ({ code: "upgrade_project_ids_invalid", error: "Fixed text.", nextStep: "project-ids inspect", state: "upgrade_needed" }),
    "project-ids inspect": async () => ({ state: "upgrade_needed", schemaVersion: 49, target: 64, preflight: PREFLIGHT, totalProjects: 2, listingLimitExceeded: false, offset: 0, nextOffset: null, projectIds }),
    "project-ids map": async args => {
      const { projects: [{ from, to }] } = JSON.parse(await readFile(args.at(-1), "utf8")), files = [];
      for (const name of ["user-schedules.json", "user-schedules.format-1.json", "user-schedules.format-2.json", "user-export-recovery.json"]) files.push(await file(name));
      await put(at.plan, "plan");
      return { state: "upgrade_needed", schemaVersion: 49, preflight: PREFLIGHT, planHash: PLAN_HASH, nextStep: "project-ids apply", review: {
        mappings: [{ from, to, status: "active", rows: { ...ROWS }, importSources: 0, retained: { "knowledge_idempotency.result_json": 4 }, completedImports: 0, unfinishedImports: { staging: 0, failed: 0 } }],
        unresolvedImportBatches: 0, evidence: { mappings: 1, sources: 0, results: 0, chunks: 1 },
        schedules: { format: 1, files, affectedProjects: hasLedger ? 1 : 0, projects: hasLedger ? [{ mapping: 0, current: ONE, retained: NONE }] : [], truncated: false },
      } };
    },
    "project-ids apply": async args => {
      const backup = join(args.at(-1), `pre-project-id-repair-v49-${UUID}`);
      await put(join(backup, "state.sqlite3"), "database before");
      await put(join(backup, "manifest.json"), JSON.stringify({ formatVersion: 1, database: { schemaVersion: 49, sha256: sha256("database before") }, attachments: [] }));
      rewrite(db);
      await writeFile(database, "database after");
      await witness({ format: 2, upgrade: { receipt: UUID, plan: PLAN_HASH, at: "t3" } });
      await rm(at.plan);
      return { state: "upgrade_needed", schemaVersion: 49, planHash: PLAN_HASH, alreadyApplied: false, backup, planRemoved: true, nextStep: "upgrade inspect" };
    },
  };
  const ctx = {
    root,
    async run(pkg, target, args) {
      assert.equal(pkg, "candidate");
      assert.equal(target, instance);
      const name = args.includes("--mapping") ? "project-ids map" : args.slice(0, 2).join(" "), answer = await answers[name](args);
      calls.push({ name, args });
      const replaced = await change(name, answer, { ...context, args });
      if (replaced) return replaced;
      return name === "upgrade apply" ? { status: 1, stdout: "", stderr: `(node) warning\n${JSON.stringify(answer)}\n` } : { status: 0, stdout: JSON.stringify(answer), stderr: "" };
    },
    async files(target) {
      assert.ok(target === instance || target === copy);
      const found = {}, from = target === copy ? copyBase : base;
      for (const entry of await readdir(from, { recursive: true, withFileTypes: true })) {
        const path = join(entry.parentPath, entry.name);
        if (entry.isFile()) found[relative(from, path)] = sha256(await readFile(path));
      }
      return found;
    },
    async read(target, query) { assert.equal(target, instance); return query(db); },
    async readLedger(target, name) { assert.equal(target, instance); return readFile(join(at.ledgers, name)).catch(() => null); },
    async clone(from, name) {
      assert.equal(from, instance);
      clones.push(name);
      await cp(base, copyBase, { recursive: true, errorOnExist: true, force: false });
      await cloned({ journal: journalIn(copy), put });
      return copy;
    },
    async refusalProbe(pkg, target, args, expected) {
      probes.push({ pkg, target, args });
      // As 0.2.0: a journal is read before the fence, and one that names another path counts as an invalid one.
      const journal = await readFile(journalIn(target), "utf8").then(JSON.parse, () => null);
      const refusal = journal && journal.payload.databasePath !== join(target.data, "state.sqlite3") ? RESTORE : FENCE;
      if (expected({ status: 1, stdout: "", stderr: `${refusal}\n`, ...probe }) !== true) throw new Error("archive: older package refused for another reason");
    },
  };
  let value = null, message = null;
  try { value = await repairProject(ctx, instance, oldId, variant); }
  catch (error) { ({ message } = error); assert.equal(safeFailure(error), message); assert.ok(!message.includes(OLD)); }
  return { value, message, calls, clones, probes, copy, root, data, db };
}
/** The message after `action` changed the answer or the traces of one command, and how many commands ran. */
const broken = async (t, name, action, options) => {
  const { message, calls } = await run(t, { ...options, change: (command, answer, context) => command === name ? action(answer, context) : undefined });
  return [message, calls.length];
};

for (const hasLedger of [true, false]) {
  test(`one invalid ID is refused, mapped from the printed JSON and repaired ${hasLedger ? "with" : "without"} a schedule ledger`, async t => {
    const { value, message, calls, clones, probes, copy, root, data } = await run(t, { hasLedger });
    assert.equal(message, null);
    assert.deepEqual(calls.map(({ name }) => name), ["upgrade inspect", "upgrade apply", "project-ids inspect", "project-ids map", "project-ids apply"]);
    assert.deepEqual(Object.keys(value).sort(), ["backup", "newId"]);
    assert.equal(value.newId, NEW);
    assert.equal(basename(value.backup), `pre-project-id-repair-v49-${UUID}`);
    assert.equal(dirname(dirname(value.backup)), root);

    const [, refused, , mapped, applied] = calls.map(({ args }) => args), mapping = mapped.at(-1);
    assert.deepEqual(JSON.parse(await readFile(mapping, "utf8")), { format: 1, projects: [{ from: OLD, to: NEW }] });
    assert.equal((await lstat(mapping)).mode & 0o777, 0o600);
    assert.ok(relative(data, mapping).startsWith(".."));
    assert.deepEqual(applied.slice(0, 5), ["project-ids", "apply", "--expect", PLAN_HASH, "--backup-dir"]);
    // Each run has a directory of its own, so the refused one is still empty.
    assert.notEqual(refused.at(-1), applied.at(-1));
    assert.deepEqual(await readdir(refused.at(-1)), []);

    // As 0.2.0 leaves it: the receipt lies beside the journal's directory, under a name with the same beginning.
    assert.deepEqual((await readdir(data)).filter(name => name.startsWith("state.sqlite3.restore")).sort(), hasLedger ? [] : ["state.sqlite3.restore", "state.sqlite3.restore-requests"]);
    assert.deepEqual(clones, [hasLedger ? "repaired-ledger" : "repaired-bare"]);
    assert.deepEqual(probes, [{ pkg: "0.2.0", target: copy, args: ["auth", "status"] }]);
  });
}

test("a valid ID, another variant or a source in another state is refused before any command", async t => {
  const input = "archive: repair needs an invalid project ID and its variant", variant = "archive: schedule ledgers do not fit the repair variant";
  const unsafe = "archive: security witness is not a private file", lacks = "archive: repair source lacks the seeded project", repaired = "archive: repair source was repaired before";
  const journal = "archive: restore journal does not fit the repair variant";
  for (const [options, message] of [
    [{ oldId: "valid" }, input], [{ oldId: "" }, input], [{ oldId: null }, input], [{ variant: "yes" }, input],
    [{ variant: false }, variant], [{ hasLedger: false, variant: true }, variant],
    [{ prepare: ({ at, put }) => put(join(at.ledgers, "user-schedules.format-2.json"), "kept") }, variant],
    [{ prepare: ({ at, put }) => put(join(at.ledgers, "user-export-recovery.json"), "journal") }, "archive: repair source holds other schedule files"],
    // A started installation that was restored, a restored one without its journal, and either with an earlier restore.
    [{ prepare: ({ at, put }) => put(at.journal, "{}") }, journal],
    [{ prepare: ({ at, put }) => put(join(dirname(at.journal), "new", "manifest.json"), "{}") }, journal],
    [{ prepare: ({ at }) => rm(at.journal), hasLedger: false }, journal],
    [{ prepare: ({ at }) => rm(dirname(at.journal), { recursive: true }), hasLedger: false }, journal],
    ...[true, false].map(hasLedger => [{ prepare: ({ at, put }) => put(`${at.database}.restore-${UUID}/journal.json`, "{}"), hasLedger }, journal]),
    // A receipt without a restore, and files beside the journal that are no receipt.
    [{ prepare: ({ at, put }) => put(at.request, "{}") }, journal],
    ...[`requests/.request-${UUID}`, `requests/${DIGEST}.json.old`, `requests/${DIGEST}/journal.json`, `requests-old/${DIGEST}.json`]
      .map(name => [{ prepare: ({ at, put }) => put(`${at.database}.restore-${name}`, "{}"), hasLedger: false }, journal]),
    [{ oldId: "_other" }, lacks], [{ prepare: ({ db }) => { db.exec("DELETE FROM knowledge_attachments"); } }, lacks],
    [{ prepare: ({ db }) => { db.exec(`INSERT INTO knowledge_tasks VALUES('${NEW}','taken')`); } }, repaired],
    [{ prepare: ({ db }) => { db.exec("INSERT INTO controller_settings VALUES('project_id_repair','{}')"); } }, repaired],
    [{ prepare: ({ db }) => { db.exec("UPDATE knowledge_history SET previous_json=' '||previous_json WHERE id=3"); } }, "archive: repair source holds history in another form"],
    [{ prepare: ({ witness }) => witness({ format: 2 }) }, "archive: repair source has another witness format"],
    [{ prepare: ({ witness }) => witness({ state: "pending" }) }, "archive: security witness is not confirmed"],
    [{ prepare: ({ at }) => writeFile(at.witness, "{") }, "archive: security witness is unreadable"],
    [{ prepare: ({ at }) => writeFile(at.witness, " ".repeat(4097)) }, unsafe],
    [{ prepare: ({ at }) => chmod(at.witness, 0o644) }, unsafe],
    [{ prepare: ({ at }) => chmod(dirname(at.witness), 0o755) }, unsafe],
    [{ prepare: ({ at }) => rm(at.witness) }, unsafe],
    [{ prepare: ({ at, root }) => link(at.witness, join(root, "alias")) }, unsafe],
    [{ prepare: async ({ at, root }) => { await rename(at.witness, join(root, "elsewhere")); await symlink(join(root, "elsewhere"), at.witness); } }, unsafe],
    [{ prepare: async ({ at, root }) => { await rename(dirname(at.witness), join(root, "linked")); await symlink(join(root, "linked"), dirname(at.witness)); } }, unsafe],
  ]) {
    const result = await run(t, options);
    assert.equal(result.message, message);
    assert.equal(result.calls.length, 0);
  }
});

test("a candidate that offers the upgrade, or does not refuse it cleanly, stops the case", async t => {
  const reports = "archive: candidate reports other invalid project IDs", reason = "archive: candidate refused the upgrade for another reason", refused = "archive: candidate did not refuse the upgrade";
  for (const [name, action, message] of [
    ["upgrade inspect", answer => { answer.nextStep = "upgrade apply"; }, "archive: candidate does not ask for the project ID repair"],
    ["upgrade inspect", answer => { answer.schemaVersion = 64; }, "archive: candidate does not ask for the project ID repair"],
    ["upgrade inspect", answer => { answer.planHash = PLAN_HASH; }, "archive: candidate offered an upgrade with an invalid project ID"],
    ["upgrade inspect", answer => { answer.projectIds.count = 2; }, reports],
    ["upgrade inspect", answer => { answer.projectIds.projects[0].idCut = true; }, reports],
    ["upgrade inspect", () => ({ status: 1, stdout: OLD, stderr: OLD }), "archive: upgrade inspection before the repair failed"],
    ["upgrade inspect", () => ({ status: 0, stdout: OLD, stderr: "" }), "archive: upgrade inspection before the repair returned no JSON"],
    ["upgrade apply", () => ({ status: 0, stdout: "{}", stderr: "" }), refused],
    ["upgrade apply", () => ({ status: 1, stdout: OLD, stderr: "" }), refused],
    ["upgrade apply", () => ({ status: 1, stdout: "", stderr: OLD }), "archive: refused upgrade returned no JSON"],
    ["upgrade apply", answer => { answer.code = "upgrade_plan_missing"; }, reason],
    ["upgrade apply", answer => { answer.committed = true; }, reason],
    ["upgrade apply", (_, { args }) => mkdir(join(args.at(-1), "pre-upgrade")), "archive: refused upgrade left a backup"],
    ["upgrade apply", (_, { at, put }) => put(`${at.database}.upgrade/plan.json`, "plan"), "archive: refused upgrade changed the instance"],
    ["upgrade apply", (_, { at }) => writeFile(at.ledger, "other ledger"), "archive: refused upgrade changed the instance"],
  ]) assert.deepEqual(await broken(t, name, action), [message, name === "upgrade inspect" ? 1 : 2]);
});

test("a listing or a review of anything else is never applied", async t => {
  const review = edit => answer => { edit(answer.review); };
  const schedules = "archive: repair review reports other schedule files", mapping = "archive: repair review holds another mapping", imports = "archive: repair review reports an import";
  const wrote = "archive: mapping inspection wrote other files than its plan";
  for (const [name, action, message, options] of [
    ["project-ids inspect", answer => { answer.totalProjects = 3; }, "archive: project ID inspection describes another database"],
    ["project-ids inspect", answer => { answer.nextOffset = 100; }, "archive: project ID inspection describes another database"],
    ["project-ids inspect", answer => { answer.projectIds.projects[0].id = "_other"; }, "archive: candidate reports other invalid project IDs"],
    ["project-ids map", answer => { answer.planHash = "short"; }, "archive: candidate proposed no project ID repair"],
    ["project-ids map", answer => { delete answer.review; }, mapping],
    ["project-ids map", review(({ mappings }) => { mappings[0].to = "valid"; }), mapping],
    ["project-ids map", review(({ mappings }) => { mappings.push(mappings[0]); }), mapping],
    ["project-ids map", review(({ mappings }) => { mappings[0].rows["knowledge_attachments.project_id"] = 1; }), "archive: repair review counts other rows than the database holds"],
    ["project-ids map", review(({ mappings }) => { delete mappings[0].rows["knowledge_history.previous_json"]; }), "archive: repair review counts other rows than the database holds"],
    ["project-ids map", review(({ mappings }) => { mappings[0].completedImports = 1; }), imports],
    ["project-ids map", review(each => { each.unresolvedImportBatches = 1; }), imports],
    ["project-ids map", review(({ evidence }) => { evidence.chunks = 2; }), "archive: repair review plans other evidence"],
    ["project-ids map", review(each => { each.schedules.files[0].sha256 = DIGEST; }), schedules],
    ["project-ids map", review(each => { each.schedules.files[0].references = NONE; }), schedules],
    ["project-ids map", review(each => { each.schedules.affectedProjects = 0; }), schedules],
    ["project-ids map", review(each => { each.schedules.files[0].present = true; }), schedules, { hasLedger: false }],
    ["project-ids map", (_, { at }) => rm(at.plan), wrote],
    ["project-ids map", (_, { at }) => writeFile(at.database, "touched"), wrote],
    ["project-ids map", (_, { at }) => writeFile(at.request, "{}"), wrote, { hasLedger: false }],
  ]) assert.deepEqual(await broken(t, name, action, options), [message, name === "project-ids inspect" ? 3 : 4]);
});

test("a repair with another outcome, backup or trace fails without its output", async t => {
  const outcome = "archive: candidate did not apply the project ID repair", misplaced = "archive: repair backup is not in its directory", other = "archive: project ID repair changed other files", rejournaled = "archive: project ID repair changed the restore journal";
  const manifest = fields => async ({ backup }) => {
    const path = join(backup, "manifest.json"), stored = JSON.parse(await readFile(path, "utf8"));
    await writeFile(path, JSON.stringify({ ...stored, database: { ...stored.database, ...fields } }));
  };
  for (const [action, message, options] of [
    [() => ({ status: 1, stdout: OLD, stderr: OLD }), "archive: project ID repair failed"],
    [answer => { answer.alreadyApplied = true; }, outcome], [answer => { answer.planRemoved = false; }, outcome], [answer => { answer.schemaVersion = 64; }, outcome],
    [answer => { answer.backup = null; }, misplaced],
    [answer => { answer.backup = answer.backup.replace("-v49-", "-v64-"); }, misplaced],
    [(answer, { root }) => { answer.backup = join(root, basename(answer.backup)); }, misplaced],
    [({ backup }) => writeFile(join(dirname(backup), "other"), ""), misplaced],
    [({ backup }) => chmod(backup, 0o755), "archive: repair backup is not private"],
    [manifest({ schemaVersion: 64 }), "archive: backup tree has another format or schema"],
    [manifest({ sha256: DIGEST }), "archive: backup tree does not match its manifest"],
    [(_, { at }) => writeFile(at.ledger, "other ledger"), other],
    [(_, { at, put }) => put(at.plan, "plan"), other],
    [(_, { at, put }) => put(join(at.ledgers, "user-schedules.format-2.json"), "kept"), other],
    [(_, { at, put }) => put(at.journal, "{}"), rejournaled],
    [(_, { at }) => writeFile(at.journal, "{}"), rejournaled, { hasLedger: false }],
    [(_, { at }) => rm(at.journal), rejournaled, { hasLedger: false }],
    [(_, { at }) => writeFile(join(dirname(at.journal), "new", "manifest.json"), "[]"), other, { hasLedger: false }],
    // Receipts are no part of the journal, but the repair may not touch them either.
    [(_, { at }) => writeFile(at.request, "{}"), other, { hasLedger: false }],
    [(_, { at }) => rm(at.request), other, { hasLedger: false }],
    [(_, { at, put }) => put(join(dirname(at.request), `${PREFLIGHT}.json`), "{}"), other, { hasLedger: false }],
    [(_, { at, put }) => put(at.request, "{}"), rejournaled],
  ]) assert.deepEqual(await broken(t, "project-ids apply", action, options), [message, 5]);
});

test("a repaired database that lost, kept or added a row, or names another plan, fails", async t => {
  const sql = text => (_, { db }) => { db.exec(text); }, evidence = edit => (_, { db }) => {
    const row = db.prepare("SELECT value_json AS text FROM controller_settings WHERE key='project_id_repair'").get(), receipt = JSON.parse(row.text);
    edit(receipt);
    db.prepare("UPDATE controller_settings SET value_json=? WHERE key='project_id_repair'").run(JSON.stringify(receipt));
  };
  const kept = "archive: repaired database still names the old ID", lost = "archive: repaired project lost or changed a row", receipt = "archive: repair receipt describes another repair";
  const witnessed = "archive: repaired installation has another witness", upgrade = { receipt: UUID, plan: PLAN_HASH, at: "t3" }, left = "archive: repair left other evidence";
  for (const [action, message] of [
    [sql(`UPDATE knowledge_threads SET project_id='${OLD}' WHERE note='one'`), kept],
    [sql(`UPDATE knowledge_history SET previous_json=json_set(previous_json,'$.projectId','${OLD}') WHERE record_kind='thread'`), kept],
    [sql("DELETE FROM knowledge_attachments WHERE note='two'"), lost],
    [sql(`UPDATE knowledge_projects SET revision=3 WHERE id='${NEW}'`), lost],
    [sql("CREATE TABLE extra(id TEXT)"), "archive: repair changed the database schema"],
    [sql("UPDATE projects SET name='Other'"), "archive: repair changed a table without project IDs"],
    [sql("DELETE FROM knowledge_threads WHERE project_id='valid'"), "archive: repair changed the number of rows"],
    [sql("INSERT INTO controller_audit_events(event_type,details_json) VALUES('other','{}')"), "archive: repair changed the number of rows"],
    [sql("UPDATE controller_audit_events SET event_type='other'"), left],
    [sql("UPDATE controller_settings SET key='other' WHERE key='project_id_repair'"), left],
    [evidence(each => { each.plan = DIGEST; }), receipt], [evidence(each => { each.schema = 64; }), receipt], [evidence(each => { each.events.last += 1; }), receipt], [evidence(each => { each.receipt = "none"; }), receipt],
    [evidence(each => { each.digest = PLAN_HASH; }), "archive: repair evidence closes another repair"],
    [sql(`UPDATE controller_audit_events SET details_json=json_set(details_json,'$.entries[0][2]','valid') WHERE event_type='knowledge.project_id_repair_evidence'`), "archive: repair evidence records another mapping"],
    [sql("UPDATE controller_audit_events SET details_json='{' WHERE event_type='knowledge.project_ids_repair_applied'"), "archive: repair evidence is unreadable"],
    [(_, { witness }) => witness({}), witnessed],
    [(_, { witness }) => witness({ format: 2, upgrade: { ...upgrade, plan: DIGEST } }), witnessed],
    [(_, { witness }) => witness({ format: 2, state: "pending", upgrade }), "archive: security witness is not confirmed"],
  ]) assert.deepEqual(await broken(t, "project-ids apply", action), [message, 5]);
});

test("a repaired database with the same rows but another value in one of them fails", async t => {
  const snapshot = (id, path, value) => `UPDATE knowledge_history SET previous_json=json_set(previous_json,'${path}','${value}') WHERE id=${id}`;
  const changed = "archive: repair changed more in a row than the project ID";
  for (const [text, message = changed] of [
    // The valid project, and values beside the new ID.
    ["UPDATE knowledge_threads SET note='x' WHERE project_id='valid'"],
    ["UPDATE knowledge_project_grants SET note='x' WHERE project_id='valid'"],
    ["UPDATE knowledge_projects SET name='x' WHERE id='valid'"],
    [`UPDATE knowledge_threads SET note='x' WHERE project_id='${NEW}'`],
    // History: a value of either project, the ID where it names no project, and another spelling of the same state.
    [snapshot(2, "$.name", "x")], [snapshot(4, "$.name", "x")], ["UPDATE knowledge_history SET previous_json=NULL WHERE id=4"],
    [snapshot(3, "$.id", NEW)], [snapshot(3, "$.title", NEW)], [snapshot(4, "$.name", NEW)],
    [`UPDATE knowledge_history SET record_id='${NEW}' WHERE id=3`],
    ["UPDATE knowledge_history SET previous_json=' '||previous_json WHERE id=2"],
    // What the repair adds rows to, and the two internal tables.
    ["UPDATE controller_settings SET value_json='{\"x\":1}' WHERE key='authentication'"],
    ["UPDATE controller_audit_events SET details_json='{\"x\":1}' WHERE event_type='other'"],
    ["UPDATE sqlite_sequence SET seq=seq+1 WHERE name='controller_audit_events'"],
    [`UPDATE security_checkpoint SET installation='${PREFLIGHT}'`],
    [`UPDATE security_checkpoint SET epoch='${EPOCH}'`, "archive: repair left the security checkpoint without a new epoch"],
  ]) assert.deepEqual(await broken(t, "project-ids apply", (_, { db }) => { assert.ok(db.prepare(text).run().changes > 0); }), [message, 5]);
});

test("each variant accepts only its own refusal of the copy", async t => {
  const line = text => ({ stderr: `${text}\n` });
  for (const [hasLedger, own, swapped, message] of [
    [true, FENCE, RESTORE, "archive: copy of a never restored installation was refused for another reason"],
    [false, RESTORE, FENCE, "archive: copy of a restored installation was refused for another reason"],
  ]) {
    assert.equal((await run(t, { hasLedger, probe: line(`(node) warning\n${own}`) })).message, null);
    for (const probe of [
      line(swapped), line(`${own}\n${swapped}`), line("Unsupported or unrecognized database schema."), line(own.slice(0, -1)), line(`${own} ${OLD}`),
      line(RESTORE.replace("invalid or corrupt journal", "changed completed replacement")), line(""), { stdout: OLD }, { status: 0 },
    ]) {
      const result = await run(t, { hasLedger, probe });
      assert.equal(result.message, message);
      assert.equal(result.value, null);
      assert.equal(result.probes.length, 1);
    }
  }
});

test("a copy with a missing, unexpected or changed restore journal is never probed", async t => {
  for (const [hasLedger, cloned] of [
    [true, ({ journal, put }) => put(journal, "{}")],
    [true, ({ journal, put }) => put(`${dirname(journal)}-${UUID}/journal.json`, "{}")],
    [true, ({ journal, put }) => put(`${dirname(journal)}-requests/${DIGEST}.json`, "{}")],
    [false, ({ journal }) => rm(journal)],
    [false, ({ journal }) => rm(dirname(journal), { recursive: true })],
    [false, ({ journal }) => writeFile(journal, "{}")],
    [false, ({ journal, put }) => put(`${dirname(journal)}-${UUID}/journal.json`, "{}")],
  ]) {
    const { message, value, clones, probes } = await run(t, { hasLedger, cloned });
    assert.equal(message, "archive: copy of the repaired installation has another restore journal");
    assert.equal(value, null);
    assert.deepEqual([clones.length, probes.length], [1, 0]);
  }
});
