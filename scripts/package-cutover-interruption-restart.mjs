// The way back after an interrupted upgrade: the candidate dies in its rehearsal, before the pending witness, and the
// released 0.2.0 goes on with its own database. What the candidate left beside it stays as it was. Once 0.2.0 has written
// again, the old plan is refused, and a new inspection upgrades. Only installed CLIs write; every failure is fixed text.
import { lstat, readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { client as commands, refusedWith, treeDigests } from "./package-cutover-return.mjs";
import { install } from "./package-cutover-schema.mjs";
import { client as requests } from "./package-cutover-seed.mjs";
import { backupDirectory, checkBackup, checkPlan, upgrade } from "./package-cutover-upgrade.mjs";

const BASELINE = "0.2.0", SCHEMA = 49, CANDIDATE_SCHEMA = 64;
const POINT = "rehearsal-copy";
/** The candidate copies in chunks of this size and dies after its first one. */
const CHUNK_BYTES = 64 * 1024;
const HASH = /^[0-9a-f]{64}$/, INSTALLATION = /^wsi_[0-9a-f-]{36}_[0-9a-f]{64}$/;
const DATABASE = "state.sqlite3", PLAN = `data/${DATABASE}.upgrade/plan.json`, SCRATCH = `data/${DATABASE}.rehearsal/`;
/** All that the candidate adds to the installation until it dies, by the paths of `ctx.files`. */
const LEFT = Object.freeze([PLAN, `${SCRATCH}rehearsal.json`, `${SCRATCH}${DATABASE}`]);

/** The candidate's refusal of a plan from before the last change, word for word from its sources. */
const STALE_REFUSED = JSON.stringify({
  code: "upgrade_base_changed",
  error: "upgrade_base_changed: The database or its security witness changed after the plan was written or the earlier page was read. Next step: upgrade inspect.",
  nextStep: "upgrade inspect",
});

const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
/** `value` holds every given field with exactly that value. */
const holds = (value, fields) => value !== null && typeof value === "object" && Object.entries(fields).every(([key, field]) => value[key] === field);
const applyArguments = (planHash, directory) => ["upgrade", "apply", "--expect", planHash, "--backup-dir", directory];

/** The files the candidate left, with their digests. Each of them must be there. */
function leftIn(files) {
  check(LEFT.every(path => HASH.test(files[path])), "interrupted upgrade left other files");
  return Object.fromEntries(LEFT.map(path => [path, files[path]]));
}
const withoutLeft = files => Object.fromEntries(Object.entries(files).filter(([path]) => !LEFT.includes(path)));

async function listed(directory, problem) {
  try { return await readdir(directory); } catch { throw new Error(`archive: ${problem}`); }
}
/** How many of the two ownership locks exist, whoever wrote them. */
async function locks(instance) {
  let found = 0;
  for (const path of [join(instance.data, `${DATABASE}.owner.lock`), join(instance.state, "controller.lock")]) {
    try { await lstat(path); found += 1; } catch (error) { if (error?.code !== "ENOENT") throw new Error("archive: ownership lock is unreadable"); }
  }
  return found;
}

/** A plan for the released database as it is now: what names it and what it is bound to. */
async function inspectPlan(candidate, instance) {
  const plan = await candidate.json(["upgrade", "inspect"], "restart upgrade inspection");
  check(holds(plan, { state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: SCHEMA, target: CANDIDATE_SCHEMA, marker: "absent", appliedPlan: null })
    && HASH.test(plan.planHash) && HASH.test(plan.preflight), "candidate proposed no upgrade of the released database");
  const payload = await checkPlan(join(instance.data, `${DATABASE}.upgrade`, "plan.json"), plan.planHash, SCHEMA);
  check(payload.base === plan.preflight, "candidate plan is bound to another base");
  return { planHash: plan.planHash, preflight: plan.preflight };
}

/** The unfinished rehearsal is private, marked, and holds the first bytes of this run's `backup` and no more. */
async function checkScratch(instance, backup, bytes) {
  const problem = "interrupted rehearsal left another copy", directory = join(instance.data, `${DATABASE}.rehearsal`);
  const modes = [];
  let marker, copy, source;
  try {
    for (const path of [directory, join(directory, "rehearsal.json"), join(directory, DATABASE)]) modes.push((await lstat(path)).mode & 0o777);
    check((await lstat(join(directory, DATABASE))).size === bytes, problem);
    [marker, copy, source] = [await readFile(join(directory, "rehearsal.json"), "utf8"), await readFile(join(directory, DATABASE)), await readFile(join(backup, DATABASE))];
  } catch { throw new Error(`archive: ${problem}`); }
  same(modes, [0o700, 0o600, 0o600], "interrupted rehearsal is not private");
  const { format, purpose, binding } = Object(parse(marker, "interrupted rehearsal has no marker"));
  check(format === 1 && purpose === "maintenance-rehearsal" && HASH.test(binding) && marker === JSON.stringify({ format, purpose, binding }), "interrupted rehearsal has another marker");
  check(bytes < source.length && copy.equals(source.subarray(0, bytes)), problem);
}

/**
 * The candidate dies after the first chunk of its rehearsal copy. Its backup is finished and everything `released` holds
 * is unchanged. Returns the backup's path and digests, and the files left in the installation.
 */
async function interrupt(ctx, instance, planHash, released) {
  const directory = await backupDirectory(ctx), cut = await ctx.interrupt(instance, applyArguments(planHash, directory), POINT);
  check(cut?.point === POINT && Number.isSafeInteger(cut.bytes) && cut.bytes > 0 && cut.bytes <= CHUNK_BYTES, "interruption returned no usable evidence");
  const problem = "interrupted upgrade left no single backup", names = await listed(directory, problem);
  check(names.length === 1, problem);
  const backup = await checkBackup(join(directory, names[0]), directory, "pre-upgrade", SCHEMA);
  await checkScratch(instance, backup, cut.bytes);
  const files = await ctx.files(instance), left = leftIn(files);
  same(withoutLeft(files), released, "interrupted upgrade changed the released installation");
  return { backup, kept: await treeDigests(backup), left };
}

/** The token with another last digit: the same form and identifier, and not the secret. */
const altered = token => `${token.slice(0, -1)}${token.endsWith("0") ? "1" : "0"}`;
/** The released controller on the returned installation: it serves the holder of its token, nobody else, and stops. */
async function checkReleased(ctx, instance, release, token) {
  await ctx.serve(BASELINE, instance, [], async ({ url }) => {
    const body = await requests(url, token)("returned read", "GET", "/api/dashboard", 200);
    check(body?.authentication?.mode === "token" && isDeepStrictEqual(body.projects, []), "returned controller answered with another installation");
    await requests(url, altered(token))("altered token check", "GET", "/api/dashboard", 401);
  });
  const status = await release.json(["auth", "status"], "returned authentication status");
  check(holds(status, { mode: "token", configuredMode: "token" }) && typeof status.token?.id === "string" && token.startsWith(`wsi_${status.token.id}_`), "returned installation has another authentication policy");
}

async function rotate(release, problem) {
  const token = (await release.json(["auth", "token", "rotate"], problem))?.token;
  check(typeof token === "string" && INSTALLATION.test(token), `${problem} returned no token`);
  return token;
}

/** The plan from before the release's last write is refused before any backup, and nothing changes. Returns its empty directory. */
async function checkStale(ctx, instance, planHash) {
  const before = await ctx.files(instance), directory = await backupDirectory(ctx);
  check(refusedWith(STALE_REFUSED)(await ctx.run("candidate", instance, applyArguments(planHash, directory))), "candidate did not refuse the stale plan as changed");
  same(await listed(directory, "stale plan backup directory is unreadable"), [], "refused stale plan left a backup");
  same(await ctx.files(instance), before, "refused stale plan changed the installation");
  return directory;
}

/**
 * Runs the whole way back on an installation of its own. The runtime lets 0.2.0 follow the candidate only through its
 * return point, which proves that no file of the release changed. Returns how long the apply of the new plan took.
 */
export async function checkRestart(ctx) {
  const instance = await ctx.instance("cut-b"), release = commands(ctx, BASELINE, instance), candidate = commands(ctx, "candidate", instance);
  await install(ctx, BASELINE, instance);
  // The installation keeps its first token to itself, so the case takes the next one.
  const token = await rotate(release, "restart seed token rotation");
  const released = await ctx.files(instance);
  await ctx.returnPoint(instance);

  const fence = await candidate.json(["auth", "fence", "inspect"], "restart fence inspection");
  check(holds(fence, { code: "security_fence_current", trusted: true, establishmentAllowed: false, schemaVersion: SCHEMA, nextStep: "upgrade inspect" }), "released fence is not in its expected state");
  const first = await inspectPlan(candidate, instance), { backup, kept, left } = await interrupt(ctx, instance, first.planHash, released);

  // 0.2.0 knows a lock's owner by its process number alone, so the candidate itself first replaces what its dead run held.
  check(await locks(instance) === 2, "interrupted upgrade did not hold both locks");
  same(await inspectPlan(candidate, instance), first, "interruption changed the proposed plan");
  check(await locks(instance) === 0, "candidate inspection left an ownership lock");
  same(leftIn(await ctx.files(instance)), left, "candidate inspection changed what the interruption left");
  await ctx.returnTo(instance);

  await checkReleased(ctx, instance, release, token);
  same(leftIn(await ctx.files(instance)), left, "released restart changed what the interruption left");
  // A start may write or not; this write is certain, so the refusal below does not depend on the start.
  check(await rotate(release, "returned token rotation") !== token, "returned token rotation kept the token");
  same(leftIn(await ctx.files(instance)), left, "released write changed what the interruption left");
  const refused = await checkStale(ctx, instance, first.planHash);

  const { applyMs } = await upgrade(ctx, instance, SCHEMA, null, (plan, payload) => {
    check(plan.planHash !== first.planHash && plan.preflight !== first.preflight && payload.base === plan.preflight, "candidate proposed the stale plan again");
  });
  // Also an empty directory would be one the retry did not remove.
  check(!(await listed(instance.data, "upgraded installation is unreadable")).includes(`${DATABASE}.rehearsal`), "retry left the interrupted rehearsal");
  same(await treeDigests(backup), kept, "retry changed the backup of the interrupted run");
  same(await listed(refused, "stale plan backup directory is unreadable"), [], "retry wrote into another backup directory");
  return { afterReturnMs: applyMs };
}
