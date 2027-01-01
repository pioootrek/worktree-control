// The offline repair of one project ID that the candidate refuses, on a stopped 0.2.0 installation. The candidate's CLI
// alone writes. The case checks what it refuses, what it plans, what it changes and which backup it takes. Every failure
// is fixed text: no answer, path, hash or identifier reaches a message.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdtemp, open, readdir, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { CANDIDATE_SCHEMA, FENCED_SCHEMA } from "./package-cutover-manifest.mjs";
import { client, databaseContents, FENCE_REFUSED, readTree, refusedWith } from "./package-cutover-return.mjs";

/** The new ID, a literal: the operator chooses it, and the candidate proposes none. */
const NEW_ID = "repaired-project";
/** The candidate's grammar as a literal: read from the package, it would only agree with itself. */
const GRAMMAR = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const HASH = /^[0-9a-f]{64}$/, UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const BACKUP = new RegExp(`^pre-project-id-repair-v${FENCED_SCHEMA}-${UUID}$`), RECEIPT = new RegExp(`^${UUID}$`);

/** Files of an instance, as `ctx.files` names them. */
const DATABASE = "data/state.sqlite3", PLAN = `${DATABASE}.project-ids/plan.json`, WITNESS = `${DATABASE}.security/witness.json`;
/** The record 0.2.0 keeps of a restore. It is moved aside, under a longer name, only when another restore follows. */
const RESTORE = `${DATABASE}.restore`, JOURNAL = `${RESTORE}/journal.json`;
/** The receipt 0.2.0 leaves beside that record for each accepted restore request, named by a digest of the request's key. */
const REQUEST = /^data\/state\.sqlite3\.restore-requests\/[0-9a-f]{64}\.json$/;
/** All that an applied repair may change. */
const REWRITTEN = new Set([DATABASE, `${DATABASE}-wal`, WITNESS]);
/** The packages' own bound on a witness. */
const WITNESS_BYTES = 4096;

/**
 * How 0.2.0 refuses a copy, word for word from its sources. It resumes an unfinished restore before it looks at the fence,
 * and its journal holds the absolute path of the database: a copied journal is refused first, as an invalid one. A copy
 * without a journal gets as far as the fence. Each variant has one answer, and the other's is a failure.
 */
const RESTORE_REFUSED = "Restore recovery stopped: invalid or corrupt journal. Preserve the database, attachments and its .restore directory; recover an isolated copy with a compatible release before retrying.";
const COPY_REFUSALS = Object.freeze({
  restored: { line: RESTORE_REFUSED, problem: "copy of a restored installation was refused for another reason" },
  neverRestored: { line: FENCE_REFUSED, problem: "copy of a never restored installation was refused for another reason" },
});

/** The schedule files the candidate reviews, in its order. Before its first start only the first can exist. */
const LEDGER = "user-schedules.json", KEPT = "user-schedules.format-2.json";
const SCHEDULE_FILES = [LEDGER, "user-schedules.format-1.json", KEPT, "user-export-recovery.json"];
const NO_REFERENCES = Object.freeze({ schedules: 0, executions: 0, mutations: 0 });
/** The seed saved one schedule on the invalid ID, once, and it never ran. */
const SEEDED_REFERENCES = Object.freeze({ schedules: 1, executions: 0, mutations: 1 });

/** Every place of schema 49 where a row names a project and the repair rewrites it, as the candidate's review names it. */
const REFERENCES = Object.freeze({
  ...Object.fromEntries(["project_grants", "role_bindings", "threads", "replies", "tasks", "relations", "memories", "attachments", "history", "idempotency", "import_sources"]
    .map(name => [`knowledge_${name}.project_id`, "project_id=@id"])),
  "knowledge_project_runtime_links.knowledge_project_id": "knowledge_project_id=@id",
  "knowledge_history.record_id": "record_kind='project' AND record_id=@id",
  // The state before a change: a project's own names it as `id`, that of any record as `projectId`.
  "knowledge_history.previous_json": "json_extract(previous_json,'$.projectId')=@id OR (record_kind='project' AND json_extract(previous_json,'$.id')=@id)",
  "knowledge_import_batches.target_project_id": "target_project_id=@id",
});
const tableOf = reference => reference.slice(0, reference.indexOf("."));
/** What the seed put into the project; without these the repair would prove little. */
const SEEDED = ["knowledge_threads.project_id", "knowledge_attachments.project_id", "knowledge_project_grants.project_id"];
/** Rows the repair adds: its receipt, and one evidence chunk with the event that closes it. */
const ADDED = new Map([["controller_settings", 1], ["controller_audit_events", 2]]);
/** Tables whose content may differ afterwards. Every other one must keep each row. */
const CHANGED = new Set(["knowledge_projects", ...Object.keys(REFERENCES).map(tableOf), ...ADDED.keys(), "security_checkpoint", "sqlite_sequence"]);
const EVENTS = Object.freeze({ chunk: "knowledge.project_id_repair_evidence", applied: "knowledge.project_ids_repair_applied" }), RECEIPT_KEY = "project_id_repair";

const sha256 = bytes => createHash("sha256").update(bytes).digest("hex");
const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
/** Whether `value` is an object that holds every given field with exactly that value. */
const holds = (value, fields) => value !== null && typeof value === "object" && Object.entries(fields).every(([key, field]) => isDeepStrictEqual(value[key], field));

/** The project under this ID and how many rows of each place name it; a place without one is left out. */
function named(db, id) {
  const counts = Object.entries(REFERENCES).map(([name, condition]) => [name, db.prepare(`SELECT count(*) AS n FROM ${tableOf(name)} WHERE ${condition}`).get({ id }).n]);
  return {
    projects: db.prepare("SELECT name,status,revision,created_at,updated_at FROM knowledge_projects WHERE id=@id").all({ id }),
    references: Object.fromEntries(counts.filter(([, rows]) => rows > 0)),
  };
}
const NOTHING = Object.freeze({ projects: [], references: {} });

/**
 * The state before a change with the new ID in the fields that {@link REFERENCES} names, and in no other. The repair
 * replaces only the ID's own characters. 0.2.0 stores what `JSON.stringify` writes, so for its rows this is the exact text.
 */
function renamedSnapshot({ record_kind: kind, previous_json: text }, oldId) {
  if (text === null) return null;
  const form = "repair source holds history in another form", state = parse(text, form);
  const keys = (kind === "project" ? ["id", "projectId"] : ["projectId"]).filter(key => state?.[key] === oldId);
  if (keys.length === 0) return text;
  check(JSON.stringify(state) === text, form);
  return JSON.stringify({ ...state, ...Object.fromEntries(keys.map(key => [key, NEW_ID])) });
}
/** The row that the repair must make of a stored one: the new ID where a field names the project, and each other value as it is. */
const renamedRow = oldId => (table, row) => {
  const next = { ...row };
  for (const name of ["knowledge_projects.id", ...Object.keys(REFERENCES)].filter(each => tableOf(each) === table)) {
    const column = name.slice(table.length + 1);
    if (column === "previous_json") next[column] = renamedSnapshot(row, oldId);
    else if (row[column] === oldId && (column !== "record_id" || row.record_kind === "project")) next[column] = NEW_ID;
  }
  // The counter of the audit events moves on by those the repair adds.
  if (table === "sqlite_sequence") next.seq += ADDED.get(row.name) ?? 0;
  return next;
};
const storedRow = (table, row) => row;
/** What the repair writes about itself is judged by its content, and the checkpoint's epoch, a random value, by being new. */
const isEvidence = (table, row) => (table === "controller_settings" && row.key === RECEIPT_KEY) || (table === "controller_audit_events" && Object.values(EVENTS).includes(row.event_type));
/** A digest of every table in {@link CHANGED}: all rows as `rowOf` gives them, in any order, without the two exceptions above. */
function changedContents(db, rowOf) {
  return Object.fromEntries([...CHANGED].map(table => {
    const rows = db.prepare(`SELECT * FROM ${table}`).all().filter(row => !isEvidence(table, row))
      .map(row => JSON.stringify(rowOf(table, table === "security_checkpoint" ? { ...row, epoch: null } : row)));
    return [table, sha256(JSON.stringify(rows.sort()))];
  }));
}

/** What the repair is judged by, read at once: both IDs, the stored evidence as text, and digests of every table, the changed ones by `rowOf`. */
const stateOf = (oldId, rowOf) => db => ({
  old: named(db, oldId), renamed: named(db, NEW_ID), contents: databaseContents(db), changed: changedContents(db, rowOf),
  epochs: db.prepare("SELECT epoch FROM security_checkpoint").all().map(({ epoch }) => epoch),
  receipts: db.prepare("SELECT value_json AS text FROM controller_settings WHERE key=@key").all({ key: RECEIPT_KEY }),
  events: db.prepare("SELECT id,event_type AS type,details_json AS text FROM controller_audit_events WHERE event_type IN (@chunk,@applied) ORDER BY id").all({ ...EVENTS }),
});

/** A new private directory below the root and outside every instance. */
async function privateDirectory(ctx, prefix) {
  try { return await mkdtemp(join(ctx.root, prefix)); } catch { throw new Error("archive: repair directory could not be created"); }
}
async function namesIn(directory) {
  try { return await readdir(directory); } catch { throw new Error("archive: repair directory is unreadable"); }
}

/**
 * The confirmed witness of the stopped instance. It is read as a private file of its own, without following a link, and
 * its bytes must be those `digest` names, which the runtime took while nothing used the instance.
 */
async function readWitness(instance, digest) {
  const path = join(instance.data, basename(dirname(WITNESS)), basename(WITNESS)), directory = dirname(path);
  const owned = stat => stat.uid === process.getuid() && (stat.mode & 0o077) === 0, unsafe = "security witness is not a private file";
  const bytes = Buffer.alloc(WITNESS_BYTES + 1);
  let size = 0, safe = false;
  try {
    const parent = await lstat(directory);
    if (parent.isDirectory() && owned(parent) && await realpath(directory) === directory) {
      const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const file = await handle.stat();
        safe = file.isFile() && file.nlink === 1 && owned(file) && file.size <= WITNESS_BYTES;
        while (safe && size < bytes.length) {
          const { bytesRead } = await handle.read(bytes, size, bytes.length - size, size);
          if (!bytesRead) break;
          size += bytesRead;
        }
      } finally { await handle.close(); }
    }
  } catch { throw new Error(`archive: ${unsafe}`); }
  check(safe && size <= WITNESS_BYTES, unsafe);
  const content = bytes.subarray(0, size);
  check(sha256(content) === digest, "security witness changed on a stopped instance");
  const payload = parse(content.toString("utf8"), "security witness is unreadable")?.payload;
  check(holds(payload, { state: "confirmed" }), "security witness is not confirmed");
  return payload;
}

/** Both ledgers of the stopped instance: the current one exactly in the variant that has one, and no kept copy yet. */
async function readLedgers(ctx, instance, hasLedger) {
  const current = await ctx.readLedger(instance, LEDGER), kept = await ctx.readLedger(instance, KEPT);
  check((current !== null) === hasLedger && kept === null, "schedule ledgers do not fit the repair variant");
  return current;
}

/**
 * The digest of the one restore journal, or null in the variant that was never restored. A restored one holds that record
 * and request receipts; any other file of a restore, as of an earlier one that was moved aside, fits neither variant.
 */
function restoreJournal(files, restored, problem) {
  const found = Object.keys(files).filter(path => path.startsWith(RESTORE));
  check(Object.hasOwn(files, JOURNAL) === restored && found.every(path => restored && (path.startsWith(`${RESTORE}/`) || REQUEST.test(path))), problem);
  return restored ? files[JOURNAL] : null;
}

/** 0.2.0 on a copy of the repaired instance, whose journal is the source's, or missing as there. The refusal is the variant's own. */
async function checkCopyRefused(ctx, instance, name, restored, journal) {
  const copy = await ctx.clone(instance, name), problem = "copy of the repaired installation has another restore journal";
  check(restoreJournal(await ctx.files(copy), restored, problem) === journal, problem);
  const refusal = restored ? COPY_REFUSALS.restored : COPY_REFUSALS.neverRestored, refused = refusedWith(refusal.line);
  // The runtime asks after its own checks of the exit and the files. Failing here names the variant; the output stays here.
  await ctx.refusalProbe("0.2.0", copy, ["auth", "status"], output => { check(refused(output), refusal.problem); return true; });
}

/** The report of exactly one ID outside the grammar: the stored one, whole and safe to copy. */
function checkReport(report, oldId) {
  check(holds(report, { count: 1, truncated: false, projects: [{ id: oldId, status: "active" }] }), "candidate reports other invalid project IDs");
}

/** While the ID remains, the candidate offers no upgrade and applies none. Neither command changes a file. */
async function checkUpgradeRefused(ctx, instance, candidate, oldId, files) {
  const offered = await candidate.json(["upgrade", "inspect"], "upgrade inspection before the repair");
  check(holds(offered, { state: "upgrade_needed", nextStep: "project-ids inspect", schemaVersion: FENCED_SCHEMA, target: CANDIDATE_SCHEMA, marker: "absent", appliedPlan: null }),
    "candidate does not ask for the project ID repair");
  check(["planHash", "decisions", "acts", "review"].every(key => !Object.hasOwn(offered, key)), "candidate offered an upgrade with an invalid project ID");
  checkReport(offered.projectIds, oldId);

  // There is no plan to name. The refusal comes before a plan is read, so its code tells the two apart.
  const directory = await privateDirectory(ctx, "backup-");
  const { status, stdout, stderr } = await ctx.run("candidate", instance, ["upgrade", "apply", "--expect", "0".repeat(64), "--backup-dir", directory]);
  check(status === 1 && stdout === "", "candidate did not refuse the upgrade");
  const refusal = parse(stderr.trimEnd().split("\n").at(-1), "refused upgrade returned no JSON");
  check(holds(refusal, { code: "upgrade_project_ids_invalid", nextStep: "project-ids inspect", state: "upgrade_needed", committed: undefined }), "candidate refused the upgrade for another reason");
  same(await namesIn(directory), [], "refused upgrade left a backup");
  same(await ctx.files(instance), files, "refused upgrade changed the instance");
}

/** The operator's mapping in a new private file. The old ID is taken from the printed JSON, as the guide tells. */
async function writeMapping(ctx, projects) {
  const file = join(await privateDirectory(ctx, "mapping-"), "mapping.json");
  try { await writeFile(file, JSON.stringify({ format: 1, projects: projects.map(({ id }) => ({ from: id, to: NEW_ID })) }), { mode: 0o600, flag: "wx" }); }
  catch { throw new Error("archive: mapping file could not be created"); }
  return file;
}

/** What the review must say about the schedule files: the current ledger by its exact bytes, or that there is none. */
function expectedSchedules(ledger) {
  const files = SCHEDULE_FILES.map(name => name === LEDGER && ledger
    ? { name, present: true, format: 2, bytes: ledger.length, sha256: sha256(ledger), references: SEEDED_REFERENCES }
    : { name, present: false, format: null, bytes: 0, sha256: null, references: NO_REFERENCES });
  const projects = ledger ? [{ mapping: 0, current: SEEDED_REFERENCES, retained: NO_REFERENCES }] : [];
  return { format: 1, files, affectedProjects: projects.length, projects, truncated: false };
}

/** What the operator approves with the hash: this one mapping, every row that names the ID, no Hub import, and the schedules. */
function checkReview(plan, oldId, { old }, ledger) {
  check(holds(plan, { state: "upgrade_needed", schemaVersion: FENCED_SCHEMA, nextStep: "project-ids apply" }) && HASH.test(plan.planHash) && HASH.test(plan.preflight), "candidate proposed no project ID repair");
  const { mappings, unresolvedImportBatches, evidence, schedules } = plan.review ?? {};
  check(Array.isArray(mappings) && mappings.length === 1 && holds(mappings[0], { from: oldId, to: NEW_ID, status: "active" }), "repair review holds another mapping");
  same(mappings[0].rows, old.references, "repair review counts other rows than the database holds");
  check(holds(mappings[0], { completedImports: 0, importSources: 0, unfinishedImports: { staging: 0, failed: 0 } }) && unresolvedImportBatches === 0, "repair review reports an import");
  same(evidence, { mappings: 1, sources: 0, results: 0, chunks: 1 }, "repair review plans other evidence");
  same(schedules, expectedSchedules(ledger), "repair review reports other schedule files");
}

/** The one backup of this run: its generated name, private and alone in its directory, at the schema of the source. */
async function checkBackup(ctx, path, directory) {
  const misplaced = "repair backup is not in its directory";
  check(typeof path === "string" && dirname(path) === directory && BACKUP.test(basename(path)), misplaced);
  same(await namesIn(directory), [basename(path)], misplaced);
  let tree;
  try { tree = await lstat(path); } catch { throw new Error(`archive: ${misplaced}`); }
  check(tree.isDirectory() && (tree.mode & 0o077) === 0, "repair backup is not private");
  await readTree(ctx, path, FENCED_SCHEMA);
}

/**
 * Everything that named the old ID names the new one, nothing else changed, and the evidence and the witness name this
 * plan. `before.changed` was derived from the rows before the repair, so it is what `after.changed` must be.
 */
function checkRepaired(before, after, oldId, planHash, witness) {
  same(after.old, NOTHING, "repaired database still names the old ID");
  same(after.renamed, before.old, "repaired project lost or changed a row");
  same(after.contents.catalogue, before.contents.catalogue, "repair changed the database schema");
  const tables = Object.entries(before.contents.tables);
  same(Object.keys(after.contents.tables), tables.map(([name]) => name), "repair changed the database schema");
  for (const [name, content] of tables) {
    const now = after.contents.tables[name];
    if (!CHANGED.has(name)) same(now, content, "repair changed a table without project IDs");
    else if (name !== "sqlite_sequence") check(now.rows === content.rows + (ADDED.get(name) ?? 0), "repair changed the number of rows");
  }

  const [stored, ...otherReceipts] = after.receipts, [chunk, applied, ...otherEvents] = after.events, unreadable = "repair evidence is unreadable";
  check(stored && otherReceipts.length === 0 && chunk?.type === EVENTS.chunk && applied?.type === EVENTS.applied && otherEvents.length === 0, "repair left other evidence");
  const receipt = parse(stored.text, unreadable);
  check(holds(receipt, { format: 1, plan: planHash, schema: FENCED_SCHEMA, mappings: 1, sources: 0, results: 0, events: { first: chunk.id, last: applied.id } })
    && RECEIPT.test(receipt.receipt), "repair receipt describes another repair");
  same(parse(chunk.text, unreadable), { format: 1, plan: planHash, receipt: receipt.receipt, chunk: 0, entries: [["project", oldId, NEW_ID]] }, "repair evidence records another mapping");
  check(holds(parse(applied.text, unreadable), { plan: planHash, receipt: receipt.receipt, digest: receipt.digest, chunks: 1 }), "repair evidence closes another repair");
  same(after.changed, before.changed, "repair changed more in a row than the project ID");
  check(after.epochs.length === 1 && HASH.test(after.epochs[0]) && after.epochs[0] !== before.epochs[0], "repair left the security checkpoint without a new epoch");
  check(holds(witness, { format: 2 }) && holds(witness.upgrade, { plan: planHash, receipt: receipt.receipt }), "repaired installation has another witness");
}

/**
 * Repairs `oldId`, the only project ID outside the candidate's grammar, in a stopped `instance` of schema 49 with a
 * trusted fence. `hasLedger` names the variant: true for an installation where 0.2.0 has started, and so left a schedule
 * ledger, and that was never restored; false for one that 0.2.0 has restored from a backup once and never started.
 *
 * The candidate must first refuse the upgrade. After the repair a copy is probed with `auth status` of 0.2.0. That
 * proves the variant's own refusal without a changed file. It says nothing about the repair: 0.2.0 refuses every copy,
 * by the path in its restore journal or by its fence.
 *
 * Returns the new ID and the absolute path of the backup the repair took, alone in a private directory below the root.
 */
export async function repairProject(ctx, instance, oldId, hasLedger) {
  check(typeof hasLedger === "boolean" && typeof oldId === "string" && oldId !== "" && !GRAMMAR.test(oldId), "repair needs an invalid project ID and its variant");
  const candidate = client(ctx, "candidate", instance), files = await ctx.files(instance), ledger = await readLedgers(ctx, instance, hasLedger);
  const others = SCHEDULE_FILES.filter(name => name !== LEDGER).map(name => `${DATABASE}.backup-operations/${name}`);
  check(others.every(path => !Object.hasOwn(files, path)), "repair source holds other schedule files");
  const restored = !hasLedger, journal = restoreJournal(files, restored, "restore journal does not fit the repair variant");
  const before = await ctx.read(instance, stateOf(oldId, renamedRow(oldId)));
  check(before.old.projects.length === 1 && SEEDED.every(name => before.old.references[name] > 0), "repair source lacks the seeded project");
  check(isDeepStrictEqual(before.renamed, NOTHING) && before.receipts.length === 0 && before.events.length === 0, "repair source was repaired before");
  check((await readWitness(instance, files[WITNESS])).format === 1, "repair source has another witness format");

  await checkUpgradeRefused(ctx, instance, candidate, oldId, files);

  const listing = await candidate.json(["project-ids", "inspect"], "project ID inspection");
  check(holds(listing, { state: "upgrade_needed", schemaVersion: FENCED_SCHEMA, target: CANDIDATE_SCHEMA, totalProjects: before.contents.tables.knowledge_projects.rows, offset: 0, nextOffset: null }),
    "project ID inspection describes another database");
  checkReport(listing.projectIds, oldId);
  const mapping = await writeMapping(ctx, listing.projectIds.projects);
  const plan = await candidate.json(["project-ids", "inspect", "--mapping", mapping], "project ID mapping inspection");
  checkReview(plan, oldId, before, ledger);
  const { [PLAN]: planned, ...unplanned } = await ctx.files(instance);
  check(HASH.test(planned) && isDeepStrictEqual(unplanned, files), "mapping inspection wrote other files than its plan");

  const { planHash } = plan, directory = await privateDirectory(ctx, "backup-");
  const applied = await candidate.json(["project-ids", "apply", "--expect", planHash, "--backup-dir", directory], "project ID repair");
  check(holds(applied, { state: "upgrade_needed", schemaVersion: FENCED_SCHEMA, planHash, alreadyApplied: false, planRemoved: true, nextStep: "upgrade inspect" }), "candidate did not apply the project ID repair");
  await checkBackup(ctx, applied.backup, directory);

  const settled = await ctx.files(instance), kept = found => Object.fromEntries(Object.entries(found).filter(([path]) => !REWRITTEN.has(path)));
  const rejournaled = "project ID repair changed the restore journal";
  check(restoreJournal(settled, restored, rejournaled) === journal, rejournaled);
  same(kept(settled), kept(files), "project ID repair changed other files");
  same(await readLedgers(ctx, instance, hasLedger), ledger, "project ID repair changed the schedule ledger");
  checkRepaired(before, await ctx.read(instance, stateOf(oldId, storedRow)), oldId, planHash, await readWitness(instance, settled[WITNESS]));

  await checkCopyRefused(ctx, instance, hasLedger ? "repaired-ledger" : "repaired-bare", restored, journal);
  return { newId: NEW_ID, backup: applied.backup };
}
