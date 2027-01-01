// A build from before the freeze of steps 50 to 64, as a real package: what it writes, fresh and upgraded from 0.2.0, is
// its own history of schema 64, which the candidate refuses; its plan is refused before any backup; and every released
// state beside it still reaches the frozen schema 64. Only installed CLIs write. Every failure is fixed text.
import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check } from "./package-archive-compare.mjs";
import { CANDIDATE_SCHEMA, expectedRegistry, FENCED_SCHEMA, transitionSteps } from "./package-cutover-manifest.mjs";
import { checkBackups } from "./package-cutover-provisional-backups.mjs";
import { checkRefusals } from "./package-cutover-provisional-refusals.mjs";
import { client, databaseContents, readTree, refusedWith } from "./package-cutover-return.mjs";
import { checkIndexes, checkMarker, checkRegistry, install, observe } from "./package-cutover-schema.mjs";
import { backupDirectory, canonical, readJson, upgrade } from "./package-cutover-upgrade.mjs";

const HASH = /^[0-9a-f]{64}$/, PRE_UPGRADE = /^pre-upgrade-v49-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** Step 50 as the builds before the freeze recorded it. Its name and all other steps are those of the frozen transition. */
const PROVISIONAL_STEP_50 = "d720c5eef040ff328401426cc18fefb560a6be7460cc355a789f169d5d07315c";
const provisional = steps => steps.map(step => step.version === 50 ? { ...step, checksum: PROVISIONAL_STEP_50 } : step);

/** The candidate's answer to a plan with the provisional step 50, word for word from its source. */
const STEPS_REFUSED = JSON.stringify({ code: "upgrade_step_mismatch",
  error: "upgrade_step_mismatch: The plan's schema steps differ from this release's. Next step: upgrade inspect.", nextStep: "upgrade inspect" });

async function entries(directory) {
  try { return await readdir(directory); } catch { throw new Error("archive: backup directory is unreadable"); }
}

/** A finished schema 64 with exactly the rows of `registry`. Returns the plan its marker records, null on a fresh one. */
async function checkFinished(ctx, instance, registry, fresh, label) {
  const found = await ctx.read(instance, observe);
  check(isDeepStrictEqual(found.registry, registry), `${label} registry differs from its literal steps`);
  checkIndexes(found.catalogue, label);
  checkMarker(found.marker, fresh, label);
  return found.marker[0].plan_hash;
}

/** `upgrade inspect` of the provisional build on its own finished database. */
async function confirm(ctx, instance, appliedPlan) {
  const answer = await client(ctx, "provisional", instance).json(["upgrade", "inspect"], "provisional upgrade confirmation");
  check(answer?.state === "current" && answer.nextStep === "none" && answer.marker === "complete", "provisional database is not current");
  check(answer.schemaVersion === CANDIDATE_SCHEMA && answer.target === CANDIDATE_SCHEMA, "provisional database has another schema");
  check(answer.appliedPlan === appliedPlan && answer.planHash === undefined, "provisional database records another plan");
}

/** The provisional build's plan for a released 49, stored with its own 15 steps. Returns its hash. */
async function propose(ctx, instance) {
  const answer = await client(ctx, "provisional", instance).json(["upgrade", "inspect"], "provisional upgrade inspection");
  check(answer?.state === "upgrade_needed" && answer.nextStep === "upgrade apply" && HASH.test(answer.planHash), "provisional build proposed no upgrade");
  check(answer.schemaVersion === FENCED_SCHEMA && answer.target === CANDIDATE_SCHEMA, "provisional proposal has another source or target");
  check(answer.marker === "absent" && answer.appliedPlan === null, "provisional proposal has another marker");
  const plan = await readJson(join(instance.data, "state.sqlite3.upgrade", "plan.json"), "provisional plan file is unreadable"), payload = plan?.payload;
  check(payload !== null && typeof payload === "object" && plan.sha256 === answer.planHash
    && createHash("sha256").update(canonical(payload)).digest("hex") === answer.planHash, "provisional plan file is another plan");
  check(payload.kind === "worktree-control/upgrade-plan" && payload.format === 2 && payload.source === FENCED_SCHEMA && payload.target === CANDIDATE_SCHEMA, "provisional plan has another format or transition");
  check(isDeepStrictEqual(payload.steps, provisional(transitionSteps(FENCED_SCHEMA))), "provisional plan has other steps");
  return answer.planHash;
}

/** Applies exactly the plan `hash`. Returns the absolute path of the build's own backup of schema 49. */
async function applyProvisional(ctx, instance, hash) {
  const directory = await backupDirectory(ctx);
  const applied = await client(ctx, "provisional", instance).json(["upgrade", "apply", "--expect", hash, "--backup-dir", directory], "provisional upgrade");
  check(applied?.state === "current" && applied.alreadyApplied === false && applied.planHash === hash && applied.planRemoved === true
    && applied.schemaVersion === CANDIDATE_SCHEMA, "provisional build did not apply its plan");
  const { backup } = applied;
  check(typeof backup === "string" && dirname(backup) === directory && PRE_UPGRADE.test(basename(backup)), "provisional backup is not in its directory");
  check(isDeepStrictEqual(await entries(directory), [basename(backup)]), "provisional build left other entries beside its backup");
  await readTree(ctx, backup, FENCED_SCHEMA);
  await confirm(ctx, instance, hash);
  return backup;
}

/**
 * In place: on a copy the fence would answer first. Everything but the steps fits this installation, so the candidate
 * must name the steps, and it must do so before it writes a backup or anything else.
 */
async function refuseStalePlan(ctx, instance, hash) {
  const directory = await backupDirectory(ctx), before = await ctx.files(instance);
  const answer = await ctx.run("candidate", instance, ["upgrade", "apply", "--expect", hash, "--backup-dir", directory]);
  check(refusedWith(STEPS_REFUSED)(answer), "candidate did not refuse the provisional plan for its steps");
  check((await entries(directory)).length === 0, "refused upgrade left a backup");
  check(isDeepStrictEqual(await ctx.files(instance), before), "refused upgrade changed the installation");
}

/** A stopped installation of 0.2.0 with exactly the released registry. */
async function released(ctx, name) {
  const instance = await ctx.instance(name);
  await install(ctx, "0.2.0", instance);
  checkRegistry((await ctx.read(instance, observe)).registry, FENCED_SCHEMA, "release 0.2.0");
  return instance;
}

/** The case with its two matrices as arguments, so that the order and the checks of this file can be tested alone. */
export async function proveProvisional(ctx, { checkRefusals: refusalsOf, checkBackups: backupsOf }) {
  const refusals = async (instance, kind) => {
    const count = await refusalsOf(ctx, instance, kind);
    check(Number.isSafeInteger(count) && count > 0, "refusal matrix counted no refusals");
    return count;
  };
  const provisionalRegistry = provisional(expectedRegistry(CANDIDATE_SCHEMA)), frozenRegistry = expectedRegistry(CANDIDATE_SCHEMA);

  const fresh = await ctx.instance("pre-fresh");
  check((await ctx.run("provisional", fresh, ["auth", "token", "generate"])).status === 0, "provisional installation failed");
  await ctx.serve("provisional", fresh, [], async () => {});
  await checkFinished(ctx, fresh, provisionalRegistry, true, "fresh provisional");
  await confirm(ctx, fresh, null);
  const freshRefusals = await refusals(fresh, "fresh");

  const upgraded = await released(ctx, "pre-upgraded"), before = await ctx.read(upgraded, databaseContents);
  const plan = await propose(ctx, upgraded), backup = await applyProvisional(ctx, upgraded, plan);
  check(await checkFinished(ctx, upgraded, provisionalRegistry, false, "upgraded provisional") === plan, "upgraded provisional marker records another plan");
  const upgradedRefusals = await refusals(upgraded, "upgraded");
  check(upgradedRefusals === freshRefusals, "provisional databases met different refusal matrices");
  const restored = await backupsOf(ctx, upgraded, backup, before);
  await checkFinished(ctx, restored, frozenRegistry, false, "restored candidate");

  const stale = await released(ctx, "pre-stale"), stalePlan = await propose(ctx, stale);
  await refuseStalePlan(ctx, stale, stalePlan);
  const { applyMs } = await upgrade(ctx, stale, FENCED_SCHEMA);
  check(await checkFinished(ctx, stale, frozenRegistry, false, "upgraded candidate") !== stalePlan, "candidate recorded the provisional plan");
  const frozenRefusals = await refusals(stale, "frozen");

  return {
    schema: CANDIDATE_SCHEMA, registrySteps: frozenRegistry.length, planSteps: transitionSteps(FENCED_SCHEMA).length,
    refusals: { fresh: freshRefusals, upgraded: upgradedRefusals, frozen: frozenRefusals },
    stalePlanRefused: true, backups: { provisionalRefused: true, releasedRestored: true }, frozenUpgrades: 2, applyMs,
  };
}

/** Returns what the run covered: counters, booleans and one timing only. */
export const checkProvisional = ctx => proveProvisional(ctx, { checkRefusals, checkBackups });
