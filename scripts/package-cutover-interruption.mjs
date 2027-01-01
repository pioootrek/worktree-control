// An installed `upgrade apply` that dies before its pending witness: while it writes its backup, while it copies that
// backup for the rehearsal, and inside the rehearsal's transaction. Each death must leave the released installation as it
// was, and the one plan the operator approved must still apply afterwards. Only installed CLIs write to an instance. A
// killed process keeps every byte it wrote, so this says nothing about a loss of power. Every failure is fixed text.
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check } from "./package-archive-compare.mjs";
import { checkMoved, checkPartialRestores } from "./package-cutover-interruption-moved.mjs";
import { checkRestart } from "./package-cutover-interruption-restart.mjs";
import { CANDIDATE_SCHEMA, FENCED_SCHEMA } from "./package-cutover-manifest.mjs";
import { client, databaseContents, refusedWith, treeDigests } from "./package-cutover-return.mjs";
import { checkMarker, checkRegistry, install, observe } from "./package-cutover-schema.mjs";
import { released } from "./package-cutover-seed.mjs";
import { backupDirectory, checkBackup, checkPlan, confirmCurrent, readJson } from "./package-cutover-upgrade.mjs";

const BASELINE = "0.2.0", DATABASE = "state.sqlite3";
const HASH = /^[0-9a-f]{64}$/, UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
/** The backup's staging directory. A failure that the process survives removes it; only a death leaves it. */
const PARTIAL = new RegExp(`^\\.pre-upgrade-v${FENCED_SCHEMA}-${UUID}\\.partial-[A-Za-z0-9]{6}$`);
/** The paths as `ctx.files` names them. */
const PLAN = `data/${DATABASE}.upgrade/plan.json`, SCRATCH = `data/${DATABASE}.rehearsal/`;
const MARKER = "rehearsal.json", SIDECARS = [`${DATABASE}-wal`, `${DATABASE}-shm`, `${DATABASE}-journal`];
/** The candidate copies this many pages at a time, so a smaller database is never partly copied between two steps. */
const STEP_PAGES = 200;
/** What a smaller database gets: each body alone fills more than 14 pages, and its request stays below the release's 64 KiB. */
const GROWTH_THREADS = 8, GROWTH_CHARACTERS = 60_000;

/** The candidate's answer to a backup directory that is a file, word for word from its sources. */
export const DESTINATION_REFUSED = JSON.stringify({
  code: "upgrade_backup_failed",
  error: "upgrade_backup_failed: The pre-upgrade backup could not be written or validated; nothing was changed. The backup directory needs free space for the database and its attachments. "
    + "If it already exists, it must belong to this user with mode 0700, and no parent directory may be writable by group or others. "
    + "An interrupted attempt can leave a hidden .partial- directory there, which is not a usable backup. Next step: upgrade apply.",
  nextStep: "upgrade apply", backupCategory: "destination",
});

const sha256 = data => createHash("sha256").update(data).digest("hex");
const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
/** `value` holds every given field with exactly that value. */
const holds = (value, fields) => value !== null && typeof value === "object" && Object.entries(fields).every(([key, field]) => value[key] === field);
const applyArguments = (planHash, directory) => ["upgrade", "apply", "--expect", planHash, "--backup-dir", directory];

/** Runs inside `ctx.read`. */
export const pageSizes = db => ({ count: db.pragma("page_count", { simple: true }), bytes: db.pragma("page_size", { simple: true }) });

/** The exact marker of a rehearsal beside `database`, a canonical path: it binds that path and the one of its directory. */
export const rehearsalMarker = database => JSON.stringify({
  format: 1, purpose: "maintenance-rehearsal", binding: sha256(JSON.stringify(["worktree-control/maintenance-rehearsal/v1", database, `${database}.rehearsal`])),
});

async function names(directory, problem) {
  try { return (await readdir(directory)).sort(); } catch { throw new Error(`archive: ${problem}`); }
}
/** The entry itself, never what a link points to; null when there is none. */
async function entry(path, problem) {
  try { return await lstat(path); } catch (error) { if (error?.code === "ENOENT") return null; throw new Error(`archive: ${problem}`); }
}
async function privateDirectory(path, problem) {
  const found = await entry(path, problem);
  check(found?.isDirectory() && (found.mode & 0o777) === 0o700, problem);
}
/** The size of a private regular file with one name. */
async function privateSize(path, problem) {
  const found = await entry(path, problem);
  check(found?.isFile() && found.nlink === 1 && (found.mode & 0o777) === 0o600, problem);
  return found.size;
}
async function bytesOf(path, problem) {
  try { return await readFile(path); } catch { throw new Error(`archive: ${problem}`); }
}

/** Synthetic threads of bounded size, written by the released CLI beside its own controller. `install` keeps its session, so the owner is recovered. */
async function grow(ctx, instance) {
  const cli = released(ctx, BASELINE, instance);
  const { token, principalId } = await cli.json("owner recovery", ["identity", "recover-owner"]) ?? {};
  check([token, principalId].every(value => typeof value === "string" && value !== ""), "growth has no owner session");
  const owner = { WORKTREE_CONTROL_OWNER_TOKEN: token };
  const projectId = (await cli.json("project creation", ["identity", "create-knowledge-project", "--name", "Growth"], owner))?.project?.id;
  check(typeof projectId === "string" && projectId !== "", "growth has no project");
  await cli.run("project grant", ["identity", "grant-knowledge", "--principal-id", principalId, "--project-id", projectId, "--permissions", "knowledge:read,knowledge:write"], owner);
  await ctx.serve(BASELINE, instance, [], async () => {
    for (let index = 0; index < GROWTH_THREADS; index += 1) await cli.write("create_thread", projectId, { title: `Growth ${index}`, body: "x".repeat(GROWTH_CHARACTERS) }, token);
  });
}

/** A stopped 0.2.0 installation whose backup takes more than one step. */
async function seed(ctx) {
  const instance = await ctx.instance("cut-a");
  await install(ctx, BASELINE, instance);
  let pages = await ctx.read(instance, pageSizes);
  const grown = pages.count <= STEP_PAGES;
  if (grown) { await grow(ctx, instance); pages = await ctx.read(instance, pageSizes); }
  check(Number.isSafeInteger(pages.count) && pages.count > STEP_PAGES && Number.isSafeInteger(pages.bytes) && pages.bytes > 0, "released database is too small for an interrupted backup");
  return { instance, pages, grown };
}

/** The fence and the plan the operator approves, and everything that must be the same after each death. */
async function propose(ctx, instance, candidate) {
  const before = await ctx.files(instance), rows = await ctx.read(instance, databaseContents), { registry, marker } = await ctx.read(instance, observe);
  checkRegistry(registry, FENCED_SCHEMA, "release 0.2.0");
  check(marker === null, "released database has an upgrade marker");
  check(Object.keys(before).every(path => path !== PLAN && !path.startsWith(SCRATCH)), "released installation holds files of an upgrade");

  const fence = await candidate.json(["auth", "fence", "inspect"], "fence inspection");
  check(holds(fence, { code: "security_fence_current", trusted: true, establishmentAllowed: false, schemaVersion: FENCED_SCHEMA, nextStep: "upgrade inspect" }), "released fence is not in its expected state");
  const started = performance.now(), answer = await candidate.json(["upgrade", "inspect"], "upgrade inspection"), inspectMs = Math.round(performance.now() - started);
  check(holds(answer, { state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: FENCED_SCHEMA, target: CANDIDATE_SCHEMA, marker: "absent", appliedPlan: null })
    && HASH.test(answer.planHash) && HASH.test(answer.preflight), "candidate proposed no upgrade");
  const payload = await checkPlan(join(instance.data, `${DATABASE}.upgrade`, "plan.json"), answer.planHash, FENCED_SCHEMA);
  check(payload.base === answer.preflight, "candidate plan has another base");

  const files = await ctx.files(instance), { [PLAN]: plan, ...others } = files;
  check(HASH.test(plan), "candidate plan is not among the files of the installation");
  same(others, before, "inspection changed the released installation");
  return { instance, files, rows, answer, planHash: answer.planHash, inspectMs };
}

/** The installation is as it was when the plan was made. Returns the digests of a rehearsal's leftover, by path. */
async function unchanged(ctx, base) {
  const files = Object.entries(await ctx.files(base.instance)), ofScratch = ([path]) => path.startsWith(SCRATCH);
  same(Object.fromEntries(files.filter(each => !ofScratch(each))), base.files, "interrupted upgrade changed the installation");
  same(await ctx.read(base.instance, databaseContents), base.rows, "interrupted upgrade changed the database");
  check((await ctx.read(base.instance, observe)).marker === null, "interrupted upgrade left an upgrade marker");
  const left = Object.fromEntries(files.filter(ofScratch));
  // A directory without files is in no list of files.
  if (Object.keys(left).length === 0) await noScratch(base.instance);
  return left;
}
async function noScratch(instance) {
  const problem = "rehearsal directory is still there";
  check(await entry(join(instance.data, `${DATABASE}.rehearsal`), problem) === null, problem);
}

/** The next inspection names the same base and the same plan in every field, and touches neither the files nor a leftover. */
async function samePlan(ctx, base, candidate, left) {
  same(await candidate.json(["upgrade", "inspect"], "inspection after an interruption"), base.answer, "inspection after an interruption gave another plan");
  same(await ctx.files(base.instance), { ...base.files, ...left }, "inspection after an interruption changed the files");
}

/** A backup that never became one: the staging directory with an unfinished database and no manifest. Returns its path. */
export async function checkPartial(directory, { pages }) {
  const problem = "interrupted backup left no partial tree", listed = await names(directory, problem);
  check(listed.length === 1 && PARTIAL.test(listed[0]), problem);
  const path = join(directory, listed[0]), inside = await names(path, problem);
  await privateDirectory(path, problem);
  check(!inside.includes("manifest.json"), "interrupted backup has a manifest");
  // SQLite's rollback journal of the unfinished copy may stand beside it.
  check(inside.includes("attachments") && inside.includes(DATABASE) && inside.every(name => ["attachments", DATABASE, `${DATABASE}-journal`].includes(name)), "partial tree has other entries");
  await privateDirectory(join(path, "attachments"), problem);
  check((await names(join(path, "attachments"), problem)).length === 0, "partial tree holds an attachment");
  check(await privateSize(join(path, DATABASE), problem) < pages.count * pages.bytes, "interrupted backup holds a whole database");
  return path;
}

/** The one backup that the interrupted run had already published and validated, with the size its manifest states. */
async function publishedBackup(directory) {
  const [name] = await names(directory, "interrupted upgrade published no backup");
  check(name !== undefined, "interrupted upgrade published no backup");
  const path = await checkBackup(join(directory, name), directory, "pre-upgrade", FENCED_SCHEMA);
  return { file: join(path, DATABASE), size: (await readJson(join(path, "manifest.json"), "published backup has no manifest")).database.size };
}

/** The rehearsal's private directory with this installation's exact marker and the copy. Returns the names beside the marker. */
async function checkScratch(instance, left) {
  const problem = "rehearsal left another directory", directory = join(instance.data, `${DATABASE}.rehearsal`), listed = await names(directory, problem);
  await privateDirectory(directory, problem);
  same(Object.keys(left).sort(), listed.map(name => `${SCRATCH}${name}`).sort(), problem);
  check(listed.includes(MARKER) && listed.includes(DATABASE) && listed.every(name => [MARKER, DATABASE, ...SIDECARS].includes(name)), "rehearsal left other entries");
  for (const name of listed) await privateSize(join(directory, name), "rehearsal left a file that is not private");
  check((await bytesOf(join(directory, MARKER), problem)).toString("utf8") === rehearsalMarker(join(instance.data, DATABASE)), "rehearsal marker names another installation");
  return listed.filter(name => name !== MARKER);
}
/** Death after the first write: the copy is exactly the first `bytes` of the backup, and nothing has opened it. */
export async function checkShortCopy(instance, left, backup, bytes) {
  const problem = "rehearsal left no short copy";
  same(await checkScratch(instance, left), [DATABASE], "rehearsal opened an unfinished copy");
  const copy = await bytesOf(join(instance.data, `${DATABASE}.rehearsal`, DATABASE), problem);
  check(Number.isSafeInteger(bytes) && bytes > 0 && copy.length === bytes && bytes < backup.size, problem);
  check((await bytesOf(backup.file, problem)).subarray(0, bytes).equals(copy), "short copy is not the start of the backup");
}
/** Death inside the transaction: the copy is complete and SQLite has opened it, so its write-ahead log stands beside it. */
export async function checkFullCopy(instance, left, backup) {
  const listed = await checkScratch(instance, left);
  check(listed.includes(`${DATABASE}-wal`), "rehearsal did not open its copy");
  check(await privateSize(join(instance.data, `${DATABASE}.rehearsal`, DATABASE), "rehearsal left no full copy") === backup.size, "rehearsal left no full copy");
}

/** A backup directory that is a file: refused by its category before anything is written, and the plan stays good. */
async function refuseDestination(ctx, base) {
  const problem = "refused backup destination is unusable", bytes = "not a directory\n";
  let file;
  try { file = join(await mkdtemp(join(ctx.root, "refused-")), "backup"); await writeFile(file, bytes, { mode: 0o600, flag: "wx" }); } catch { throw new Error(`archive: ${problem}`); }
  check(refusedWith(DESTINATION_REFUSED)(await ctx.run("candidate", base.instance, applyArguments(base.planHash, file))), "candidate did not refuse the backup destination");
  check(await privateSize(file, problem) === bytes.length && (await bytesOf(file, problem)).toString("utf8") === bytes, "refused upgrade changed the backup destination");
  same(await unchanged(ctx, base), {}, "refused upgrade left a rehearsal");
}

/** The approved plan applied after the three deaths, and applied once more, which must change nothing. */
async function retry(ctx, { instance, planHash }, candidate, keep) {
  const directory = await backupDirectory(ctx), started = performance.now();
  const applied = await candidate.json(applyArguments(planHash, directory), "upgrade after the interruptions"), retryMs = Math.round(performance.now() - started);
  check(holds(applied, { state: "current", alreadyApplied: false, planHash, planRemoved: true, schemaVersion: CANDIDATE_SCHEMA }), "candidate did not apply the same plan");
  await checkBackup(applied.backup, directory, "pre-upgrade", FENCED_SCHEMA);
  await keep(directory);
  await confirmCurrent(ctx, instance, planHash);
  await noScratch(instance);
  const files = await ctx.files(instance), rows = await ctx.read(instance, databaseContents), { registry, marker } = await ctx.read(instance, observe);
  check(Object.keys(files).every(path => path !== PLAN && !path.startsWith(SCRATCH)), "applied upgrade left its plan or a rehearsal");
  checkRegistry(registry, CANDIDATE_SCHEMA, "upgraded 0.2.0");
  checkMarker(marker, false, "upgraded 0.2.0");
  check(marker[0].plan_hash === planHash, "upgrade marker records another plan");

  const unused = await backupDirectory(ctx), again = await candidate.json(applyArguments(planHash, unused), "repeated upgrade");
  check(holds(again, { state: "current", alreadyApplied: true, planHash, receipt: null, backup: null, planRemoved: true, schemaVersion: CANDIDATE_SCHEMA }), "candidate did not recognise the applied plan");
  check((await names(unused, "unused backup directory is unreadable")).length === 0, "repeated upgrade left a backup");
  await noScratch(instance);
  same(await ctx.files(instance), files, "repeated upgrade changed the installation");
  same(await ctx.read(instance, databaseContents), rows, "repeated upgrade changed the database");
  return retryMs;
}

/** The case with its other files as arguments, so that the order and the checks of this one can be tested alone. */
export async function proveInterruption(ctx, { checkPartialRestores: partialRestores, checkMoved: moved, checkRestart: restart }) {
  const { instance, pages, grown } = await seed(ctx), candidate = client(ctx, "candidate", instance);
  const base = await propose(ctx, instance, candidate);
  await refuseDestination(ctx, base);

  /** Every backup directory with its entries as they were first seen. No later command may change one. */
  const trees = [];
  const keep = async path => { trees.push({ path, files: await treeDigests(path) }); };
  const confirmTrees = async () => { for (const { path, files } of trees) same(await treeDigests(path), files, "an earlier backup tree changed"); };
  const interrupt = async point => {
    const directory = await backupDirectory(ctx), evidence = await ctx.interrupt(instance, applyArguments(base.planHash, directory), point);
    check(holds(evidence, { point }) && Number.isFinite(evidence.ms), "interruption has no evidence of its point");
    await confirmTrees();
    await keep(directory);
    return { directory, evidence, left: await unchanged(ctx, base) };
  };

  const first = await interrupt("backup-copy"), { total, remaining } = first.evidence;
  check(total === pages.count && Number.isSafeInteger(remaining) && remaining > 0 && remaining < total, "interrupted backup was not under way");
  same(first.left, {}, "interrupted backup started a rehearsal");
  const partial = await checkPartial(first.directory, { pages });
  await samePlan(ctx, base, candidate, first.left);
  await partialRestores(ctx, partial);

  const second = await interrupt("rehearsal-copy"), { bytes } = second.evidence, copied = await publishedBackup(second.directory);
  await checkShortCopy(instance, second.left, copied, bytes);
  await samePlan(ctx, base, candidate, second.left);
  // The original stays where it is, for the next death and the retry.
  await moved(ctx, await ctx.clone(instance, "cut-moved"), base.planHash);

  // The leftover was a short copy. The candidate only ever creates a copy, so a full one shows that it removed that one first.
  const third = await interrupt("rehearsal-transaction"), rehearsed = await publishedBackup(third.directory);
  await checkFullCopy(instance, third.left, rehearsed);
  await samePlan(ctx, base, candidate, third.left);

  const retryMs = await retry(ctx, base, candidate, keep);
  const { afterReturnMs } = await restart(ctx) ?? {};
  check(Number.isFinite(afterReturnMs), "released restart reported no result");
  await confirmTrees();
  return {
    sourceSchema: FENCED_SCHEMA, schema: CANDIDATE_SCHEMA, interrupted: { here: 3, beforeRestart: 1 }, pages: { total, remaining }, grown, copyBytes: bytes, backupBytes: copied.size,
    refusals: { destination: 1, partialRestores: 2, moved: 2, changedBase: 1 }, inspectionsUnchanged: 3, samePlanApplied: true, repeatUnchanged: true, leftoverRemoved: true,
    backupTreesKept: trees.length, releasedRestarted: true,
    ms: { inspect: base.inspectMs, backupCopy: first.evidence.ms, rehearsalCopy: second.evidence.ms, rehearsalTransaction: third.evidence.ms, retry: retryMs, afterReturn: afterReturnMs },
  };
}

/** Returns what the run covered: counters, booleans, sizes and timings only. */
export async function checkInterruption(ctx, baseline) {
  check(baseline === BASELINE, "unsupported interruption baseline");
  return proveInterruption(ctx, { checkPartialRestores, checkMoved, checkRestart });
}
