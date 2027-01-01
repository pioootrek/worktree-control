// What an interrupted upgrade leaves, where it must not be used: an unfinished backup is no source of a restore, and the
// private copy of a rehearsal is not removed by an installation at another path. The path is another one because the
// runtime copied the instance; a renamed one is not tested. Only installed CLIs write. Every failure is fixed text: no
// answer, path, hash or identifier reaches a message.
import { lstat, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { CANDIDATE_SCHEMA, FENCED_SCHEMA } from "./package-cutover-manifest.mjs";
import { copyRefused } from "./package-cutover-provisional-backups.mjs";
import { client, refusedWith, treeDigests } from "./package-cutover-return.mjs";
import { backupDirectory, checkBackup, checkPlan } from "./package-cutover-upgrade.mjs";

const HASH = /^[0-9a-f]{64}$/;
/** The staging directory of a pre-upgrade backup of schema 49: a hidden name from the backup's own and six characters. */
const PARTIAL = /^\.pre-upgrade-v49-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.partial-[A-Za-z0-9]{6}$/;
const SCRATCH = "state.sqlite3.rehearsal", MARKER = "rehearsal.json", COPY = "state.sqlite3";
/** The candidate's own bound on the marker. */
const MARKER_BYTES = 512;

/** The candidate's refusals word for word from its sources; the first names the state, the second what stopped the rehearsal. */
const FENCED_REFUSED = JSON.stringify({
  code: "upgrade_wrong_state", error: "upgrade_wrong_state: The database is not in the state this command needs. Next step: auth fence resume.",
  nextStep: "auth fence resume", state: "fenced",
});
const STORAGE_GUIDANCE = "The private directory beside the database whose name ends in .rehearsal is not private to this user, holds something unexpected or carries no proof that a rehearsal of this database made it. "
  + "Nothing in it was removed. Inspect it and move it away, then try again.";
/** `backup` is the generated name of the backup of that run, which the candidate keeps and names. */
const storageRefused = backup => JSON.stringify({
  code: "upgrade_rehearsal_failed",
  error: "upgrade_rehearsal_failed: The upgrade stopped at its rehearsal on a private copy of the pre-upgrade backup; the database, its security witness, credentials and plan are unchanged, and the backup was kept. "
    + "The details name the cause. Next step: upgrade inspect.",
  nextStep: "upgrade inspect", state: "upgrade_needed",
  details: {
    findings: [{ table: "rehearsal", id: "storage", problem: STORAGE_GUIDANCE }, { table: "backup", id: backup, problem: "the validated backup of this run, which was kept" }],
    count: 2, truncated: false,
  },
});
/** 0.2.0 reads the manifest first and prints the system's own error for the missing file, with its path. */
const manifestMissing = tree => `ENOENT: no such file or directory, lstat '${join(tree, "manifest.json")}'`;

/** `value` holds every given field with exactly that value. */
const holds = (value, fields) => value !== null && typeof value === "object" && Object.entries(fields).every(([key, field]) => value[key] === field);
async function namesOf(directory, problem) {
  try { return (await readdir(directory)).sort(); } catch { throw new Error(`archive: ${problem}`); }
}

/**
 * Both packages refuse the unfinished backup at `partialPath`, the absolute path of the staging directory itself, as the
 * source of an offline restore. Each tries it on a new instance, which stays without a file, and the tree with whatever
 * SQLite left beside its database stays as it was. 0.2.0 takes no confirmation: with one it would refuse its arguments.
 */
export async function checkPartialRestores(ctx, partialPath) {
  check(typeof partialPath === "string" && dirname(dirname(partialPath)) === ctx.root && PARTIAL.test(basename(partialPath)), "partial backup is not in a backup directory of the root");
  const unreadable = "partial backup directory is unreadable", alone = [basename(partialPath)], tree = await treeDigests(partialPath);
  check(typeof tree[COPY] === "string" && tree.attachments === null && !Object.hasOwn(tree, "manifest.json"), "partial backup is not an unfinished backup");
  check(isDeepStrictEqual(await namesOf(dirname(partialPath), unreadable), alone), "partial backup is not alone in its directory");

  const restores = [
    { pkg: "candidate", name: "partial-candidate", args: ["--confirm", "replace-entire-installation"], refused: copyRefused },
    { pkg: "0.2.0", name: "partial-020", args: [], refused: refusedWith(manifestMissing(partialPath)) },
  ];
  for (const { pkg, name, args, refused } of restores) {
    const instance = await ctx.instance(name);
    check(refused(await ctx.run(pkg, instance, ["backup", "restore", partialPath, ...args])), `${pkg} did not refuse the partial backup as expected`);
    // So neither a database nor a request record nor a journal.
    check(isDeepStrictEqual(await ctx.files(instance), {}), `${pkg} left files after the refused restore`);
    check(isDeepStrictEqual(await treeDigests(partialPath), tree) && isDeepStrictEqual(await namesOf(dirname(partialPath), unreadable), alone), `${pkg} changed the partial backup`);
  }
}

/**
 * The leftover is what a rehearsal writes and nothing else: private, the two names and a complete marker. So when the
 * candidate refuses it as foreign storage, only the binding of the marker to another path is left as the reason.
 */
async function checkLeftover(instance) {
  const root = join(instance.data, SCRATCH), problem = "moved rehearsal leftover is not a complete private one";
  check(isDeepStrictEqual(await namesOf(root, problem), [MARKER, COPY]), problem);
  let directory, files, text = null;
  try {
    directory = await lstat(root);
    files = await Promise.all([MARKER, COPY].map(name => lstat(join(root, name))));
    if (files[0].isFile() && files[0].size <= MARKER_BYTES) text = await readFile(join(root, MARKER), "utf8");
  } catch { throw new Error(`archive: ${problem}`); }
  check(directory.isDirectory() && (directory.mode & 0o777) === 0o700 && files.every(file => file.isFile() && file.nlink === 1 && (file.mode & 0o777) === 0o600) && text !== null, problem);
  const binding = parse(text, problem)?.binding;
  check(HASH.test(binding) && text === JSON.stringify({ format: 1, purpose: "maintenance-rehearsal", binding }), problem);
}
/** The digests of the leftover alone, from those of the whole instance. */
const leftoverOf = files => Object.fromEntries(Object.entries(files).filter(([path]) => path.startsWith(`data/${SCRATCH}/`)));
const applyArguments = (planHash, directory) => ["upgrade", "apply", "--expect", planHash, "--backup-dir", directory];

/**
 * `clone` is a copy of a stopped schema 49 instance whose `upgrade apply` of the plan `planHash` died while it wrote the
 * rehearsal copy. At its new path the fence refuses that plan before a backup is made. After the protected resume, which
 * ends every credential, the pending upgrade gets a plan of its own, and its apply refuses the other path's leftover: its
 * backup is kept, and neither the leftover nor anything else in the instance changes. Nothing is removed here either.
 */
export async function checkMoved(ctx, clone, planHash) {
  check(HASH.test(planHash), "moved case names no plan");
  const candidate = client(ctx, "candidate", clone), before = await ctx.files(clone), leftover = leftoverOf(before);
  await checkLeftover(clone);
  const kept = files => isDeepStrictEqual(leftoverOf(files), leftover);

  const unused = await backupDirectory(ctx);
  check(refusedWith(FENCED_REFUSED)(await ctx.run("candidate", clone, applyArguments(planHash, unused))), "moved installation did not refuse the plan as fenced");
  check((await namesOf(unused, "moved backup directory is unreadable")).length === 0, "fenced apply left a backup");
  check(isDeepStrictEqual(await ctx.files(clone), before), "fenced apply changed the moved installation");

  const fence = await candidate.json(["auth", "fence", "inspect"], "moved fence inspection");
  check(holds(fence, { code: "security_fence_recovery_required", trusted: false, establishmentAllowed: false, schemaVersion: FENCED_SCHEMA, nextStep: "auth fence resume" })
    && HASH.test(fence.preflight), "moved fence is not in its expected state");
  check(isDeepStrictEqual(await ctx.files(clone), before), "moved fence inspection changed the installation");
  const resumed = await candidate.json(["auth", "fence", "resume", "--expect", fence.preflight, "--mode", "token"], "moved fence resume");
  check(holds(resumed, { code: "security_fence_current", trusted: true, changed: true, quarantined: true, schemaVersion: CANDIDATE_SCHEMA, nextStep: "upgrade inspect" }), "moved fence was not resumed");
  check(kept(await ctx.files(clone)), "moved fence resume changed the rehearsal leftover");

  const plan = await candidate.json(["upgrade", "inspect"], "moved upgrade inspection");
  check(holds(plan, { state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: CANDIDATE_SCHEMA, target: CANDIDATE_SCHEMA, marker: "pending", appliedPlan: null })
    && HASH.test(plan.planHash) && plan.planHash !== planHash, "moved installation has no pending upgrade of its own");
  await checkPlan(join(clone.data, "state.sqlite3.upgrade", "plan.json"), plan.planHash, CANDIDATE_SCHEMA);
  const pending = await ctx.files(clone);
  check(kept(pending), "moved upgrade inspection changed the rehearsal leftover");

  const directory = await backupDirectory(ctx);
  const refused = await ctx.run("candidate", clone, applyArguments(plan.planHash, directory));
  const backups = await namesOf(directory, "moved backup directory is unreadable");
  check(backups.length === 1, "moved apply did not keep exactly one backup");
  check(refusedWith(storageRefused(backups[0]))(refused), "moved apply did not refuse the foreign rehearsal leftover");
  await checkBackup(join(directory, backups[0]), directory, "pre-upgrade", CANDIDATE_SCHEMA);
  check(isDeepStrictEqual(await ctx.files(clone), pending), "refused rehearsal changed the moved installation");
  // The digests hold no modes.
  await checkLeftover(clone);
}
