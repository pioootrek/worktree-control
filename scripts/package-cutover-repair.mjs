// The way back from the offline project ID repair: 0.2.0 runs again with the old ID, each time in an installation of its
// own. Three points: right after the repair, after the candidate has run and rewritten the schedule ledger, and from an
// installation that never had a ledger. No backup holds that ledger, so the case carries it over as the operator does.
import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, checkSame, parse, readBundle } from "./package-archive-compare.mjs";
import { repairProject } from "./package-cutover-project-ids.mjs";
import { checkReturnedSchedules, seedRepair } from "./package-cutover-repair-seed.mjs";
import { client, databaseContents, readTree, resumeFence, treeDigests } from "./package-cutover-return.mjs";
import { client as api } from "./package-cutover-seed.mjs";
import { upgrade } from "./package-cutover-upgrade.mjs";

const BASELINE = "0.2.0", SCHEMA = 49;
const HASH = /^[0-9a-f]{64}$/;
/** The ledger beside the database, and the copy the candidate keeps when it rewrites a format 2 ledger. */
const LEDGER = "user-schedules.json", KEPT = "user-schedules.format-2.json";
const LEDGER_FILES = /(?:^|\/)user-schedules[^/]*\.json$/;

const isObject = value => value !== null && typeof value === "object" && !Array.isArray(value);
const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);

/** One stored ledger: its bytes, and its payload with the digest that stands beside it. */
export function parseLedger(bytes) {
  check(Buffer.isBuffer(bytes), "schedule ledger is missing");
  const record = parse(bytes.toString("utf8"), "schedule ledger is unreadable");
  check(isObject(record) && isDeepStrictEqual(Object.keys(record).sort(), ["payload", "sha256"]) && isObject(record.payload) && HASH.test(record.sha256), "schedule ledger is unreadable");
  return { bytes, record };
}
const ledgerOf = async (ctx, instance, name = LEDGER) => parseLedger(await ctx.readLedger(instance, name));

/** What the seed left: an enabled schedule on the invalid ID, a disabled one on the valid project, one receipt each, no run. */
export function checkSeededLedger({ record: { payload } }, { oldId, validId, overview }) {
  const { format, schedules, executions, mutations, mutationGeneration } = payload;
  check(format === 2 && [schedules, executions, mutations].every(Array.isArray), "seeded ledger has another format");
  check(schedules.length === 2 && mutations.length === 2 && executions.length === 0, "seeded ledger holds other records");
  const enabled = schedules.find(each => each?.projectId === oldId), disabled = schedules.find(each => each?.projectId === validId);
  check(enabled?.enabled === true && Number.isFinite(enabled.nextAt) && disabled?.enabled === false && disabled.nextAt === null, "seeded ledger holds other schedules");
  check(typeof mutationGeneration === "string" && mutationGeneration === overview?.mutationGeneration, "seeded ledger has another mutation generation");
}

/** The candidate's own ledger: the settings under the old ID and owner, the enabled schedule suspended, no credential or receipt. */
export function checkMigratedLedger({ record: { payload } }, seeded) {
  const schedules = seeded.record.payload.schedules.map(({ projectId, scope, targetId, enabled, intervalSeconds, retainCount, retainDays, id, ownerId, version, restoreGeneration, retention }) => ({
    projectId, scope, targetId, enabled, intervalSeconds, retainCount, retainDays, id, version, restoreGeneration, retention,
    owner: { kind: "account", accountId: ownerId }, nextAt: null, suspended: enabled ? "upgraded" : null, reason: null,
  }));
  same(payload, { format: 3, schedules, executions: [] }, "candidate migrated the schedules differently");
}

/** Every value but the momentary `maintenance`, which only says whether the backup executor is busy. */
const settled = overview => ({ ...overview, maintenance: null });

/** Whether the database holds the thread, by the number of its rows. */
const threadRows = (ctx, instance, threadId) => ctx.read(instance, db => db.prepare("SELECT count(*) AS n FROM knowledge_threads WHERE id = ?").get(threadId).n);

/** 0.2.0 restores a backup into a new instance, and the database is the one the backup was taken from. */
async function restoreInto(ctx, name, tree, before) {
  const instance = await ctx.instance(name), started = performance.now();
  const { status, stdout } = await ctx.run(BASELINE, instance, ["backup", "restore", tree.path]);
  check(status === 0 && stdout.trim() === "Backup restored.", "released version did not restore the backup");
  const restoreMs = Math.round(performance.now() - started);
  same(await ctx.read(instance, databaseContents), before, "restored database differs from the one before the repair");
  check(await ctx.readLedger(instance, LEDGER) === null && await ctx.readLedger(instance, KEPT) === null, "a restore brought back a schedule ledger");
  return { instance, old: client(ctx, BASELINE, instance), restoreMs };
}

/**
 * One return. `ledger` names the instance and file the operator puts back before the first start, or is null; `seeded` is
 * the ledger of the seed. `later` is a record the candidate wrote after the backup, or null when there is none yet.
 */
export async function returnFromRepair(ctx, name, tree, { area, before, seed, seeded, ledger, later }) {
  const { instance, old, restoreMs } = await restoreInto(ctx, name, tree, before);
  const token = await resumeFence(ctx, BASELINE, instance, old);

  // Records, history and attachment bytes under the old ID, by the release's own canonical export.
  const { bundle, oldId } = seed, directory = join(area, name);
  await old.json(["backup", "export-project", oldId, directory], "returned project export", { WORKTREE_CONTROL_OWNER_TOKEN: token });
  const after = await readBundle(directory);
  checkSame(bundle, after, "returned project differs from the one before the repair");
  check(after.manifest.data.sha256 === bundle.manifest.data.sha256 && after.manifest.schemaVersion === SCHEMA, "returned project export has other bytes");

  // A session from after the resume: the release shows a schedule to its owner only, and no older session works.
  const owner = (await old.json(["identity", "recover-owner"], "returned owner recovery"))?.token;
  check(typeof owner === "string" && owner.length > 0, "returned owner recovery returned no session");
  if (ledger) {
    await ctx.copyLedger(ledger.from, instance, ledger.name);
    same((await ledgerOf(ctx, instance)).record, seeded.record, "copied schedule ledger differs from the seeded one");
  }
  const threadId = bundle.snapshot.threads[0]?.id;
  check(typeof threadId === "string", "seeded project lacks a thread");
  const overview = await ctx.serve(BASELINE, instance, [], async ({ url }) => {
    await old.reads(token, { projectId: oldId, threadId }, "returned installation lacks an earlier record");
    if (later) await old.lacks(token, { projectId: oldId, threadId: later }, "returned installation answers for a later record");
    return api(url, owner)("schedule overview", "GET", "/api/user-backups", 200);
  });
  checkReturnedSchedules(overview, ledger ? seed.overview : null);

  // The release has read and saved it: nothing ran, and its receipts and generation are still there.
  const { record } = await ledgerOf(ctx, instance);
  if (ledger) same(record, seeded.record, "returned installation changed the schedule ledger");
  else check(record.payload.format === 2 && ["schedules", "executions", "mutations"].every(key => isDeepStrictEqual(record.payload[key], [])), "returned installation invented a schedule");
  if (later) check(await threadRows(ctx, instance, later) === 0, "returned database holds a later record");
  return { overview, restoreMs };
}

/** The repaired and upgraded installation runs twice with the candidate: the ledger is migrated once and then left alone. */
export async function runCandidateTwice(ctx, source, newId, seeded) {
  same((await ledgerOf(ctx, source)).bytes, seeded.bytes, "upgrade changed the schedule ledger");
  check(await ctx.readLedger(source, KEPT) === null, "ledger copy exists before the first start");
  const candidate = client(ctx, "candidate", source), body = "tylko u kandydata";
  const written = await ctx.serve("candidate", source, [], () => candidate.json(["knowledge", "create_thread", "--json", JSON.stringify({ projectId: newId, title: "Po naprawie", body })], "later record"));
  const threadId = written?.thread?.id;
  check(typeof threadId === "string" && threadId.length > 0, "later record was not returned");
  const migrated = await ledgerOf(ctx, source), kept = await ledgerOf(ctx, source, KEPT);
  checkMigratedLedger(migrated, seeded);
  // By content. Its bytes may differ in the order of keys, which is reported and never required.
  same(kept.record, seeded.record, "ledger copy differs from the released ledger");

  const read = await ctx.serve("candidate", source, [], () => candidate.json(["knowledge", "thread", "--json", JSON.stringify({ projectId: newId, threadId })], "later record after the restart"));
  check(read?.id === threadId && read.projectId === newId && read.body === body && await threadRows(ctx, source, threadId) === 1, "later record did not survive the restart");
  const restarted = await ledgerOf(ctx, source);
  same(restarted.record, migrated.record, "candidate restart changed the schedule ledger");
  same((await ledgerOf(ctx, source, KEPT)).bytes, kept.bytes, "candidate restart changed the ledger copy");
  return { threadId, ledgerCopyByteIdentical: kept.bytes.equals(seeded.bytes), ledgerBytesStable: restarted.bytes.equals(migrated.bytes) };
}

/** An installation 0.2.0 restored but never started has no ledger. The candidate starts an empty one and keeps no copy. */
export async function startWithoutLedger(ctx, instance) {
  const ledgers = async () => Object.keys(await ctx.files(instance)).filter(path => LEDGER_FILES.test(path)).length;
  check(await ledgers() === 0, "installation that never ran has a schedule ledger");
  await ctx.serve("candidate", instance, [], async () => {});
  same((await ledgerOf(ctx, instance)).record.payload, { format: 3, schedules: [], executions: [] }, "candidate started another ledger than an empty one");
  check(await ledgers() === 1, "candidate kept a copy of a ledger that never existed");
}

/** Returns what the run covered: counters, booleans, timings and schema numbers only. */
export async function checkRepair(ctx, baseline) {
  check(baseline === BASELINE, "unsupported repair baseline");
  const source = await ctx.instance("source"), seed = await seedRepair(ctx, source);
  const seeded = await ledgerOf(ctx, source);
  checkSeededLedger(seeded, seed);
  check(seed.bundle.manifest.projectId === seed.oldId && seed.bundle.objects.size > 0, "seeded project lacks its ID or an attachment");
  let area;
  try { area = await mkdtemp(join(ctx.root, "repair-")); } catch { throw new Error("archive: repair directory could not be created"); }
  const first = join(area, "first");
  await client(ctx, BASELINE, source).json(["backup", "create", first], "first backup");
  const trees = [await readTree(ctx, first, SCHEMA)];
  /** A backup the repair took, with the attachments of the untouched source. */
  const repairTree = async path => {
    const tree = await readTree(ctx, path, SCHEMA);
    check(tree.attachments.length > 0, "repair backup holds no attachment");
    same(tree.attachments, trees[0].attachments, "repair backup holds other attachments");
    trees.push(tree);
    return tree;
  };

  const before = await ctx.read(source, databaseContents);
  const { newId, backup } = await repairProject(ctx, source, seed.oldId, true);
  check(typeof newId === "string" && newId !== seed.oldId, "repair kept the old project ID");
  const pre = await repairTree(backup), repaired = await ctx.files(source);
  same((await ledgerOf(ctx, source)).bytes, seeded.bytes, "repair changed the schedule ledger");
  const state = { area, before, seed, seeded };

  // Point 1. Before the candidate's first start the ledger is still the released one.
  const one = await returnFromRepair(ctx, "back-early", pre, { ...state, ledger: { from: source, name: LEDGER }, later: null });
  same(await ctx.files(source), repaired, "the way back changed the repaired installation");

  const { applyMs } = await upgrade(ctx, source, SCHEMA);
  const ran = await runCandidateTwice(ctx, source, newId, seeded), upgraded = await ctx.files(source);

  // Point 2. After it, the released ledger exists only as the copy the candidate kept.
  const two = await returnFromRepair(ctx, "back-late", pre, { ...state, ledger: { from: source, name: KEPT }, later: ran.threadId });
  same(settled(two.overview), settled(one.overview), "the two returns list other schedules");
  same(await ctx.files(source), upgraded, "the way back changed the upgraded installation");

  // Point 3. The resume makes this database another one than the source's, so its own state is what must come back.
  const { instance: bare, old } = await restoreInto(ctx, "bare", trees[0], before);
  await resumeFence(ctx, BASELINE, bare, old);
  const bareBefore = await ctx.read(bare, databaseContents);
  const bareRepair = await repairProject(ctx, bare, seed.oldId, false), bareTree = await repairTree(bareRepair.backup);
  await upgrade(ctx, bare, SCHEMA);
  await startWithoutLedger(ctx, bare);
  const bareUpgraded = await ctx.files(bare);
  await returnFromRepair(ctx, "back-bare", bareTree, { ...state, before: bareBefore, ledger: null, later: null });
  same(await ctx.files(bare), bareUpgraded, "the way back changed the upgraded installation");

  for (const tree of trees) same(await treeDigests(tree.path), tree.files, "a restore changed its backup");
  return {
    points: 3, sourceSchema: SCHEMA, tables: Object.keys(before.tables).length, attachments: pre.attachments.length,
    schedulesReturned: two.overview.schedules.length, noLedgerVariant: true, laterRecordsLost: 1,
    ledgerCopyByteIdentical: ran.ledgerCopyByteIdentical, ledgerBytesStable: ran.ledgerBytesStable, applyMs, restoreMs: one.restoreMs,
  };
}
