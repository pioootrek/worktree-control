// The backups a provisional build leaves, in the hands of the candidate: a copy of a provisional schema 64 is refused
// before anything is written, and the copy of the released schema 49 from before the provisional upgrade is the way out.
// Only installed CLIs write. Every failure is fixed text: no answer, path, hash or identifier reaches a message.
import { lstat, mkdtemp, readdir, readFile } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { CANDIDATE_SCHEMA, FENCED_SCHEMA } from "./package-cutover-manifest.mjs";
import { client, databaseContents, readTree, treeDigests } from "./package-cutover-return.mjs";
import { checkRegistry, observe } from "./package-cutover-schema.mjs";
import { confirmCurrent } from "./package-cutover-upgrade.mjs";

const HASH = /^[0-9a-f]{64}$/, UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const preUpgrade = schema => new RegExp(`^pre-upgrade-v${schema}-${UUID}$`);
/** The packages' own bound on a plan file. */
const PLAN_BYTES = 8 * 1024 * 1024;
/**
 * How the candidate refuses a copy that does not pass its checks, from its sources. It has one answer for every such copy
 * and never names the unrecognised history, so the provisional build must first show that the same copy is sound.
 */
const COPY_REFUSED = Object.freeze({ error: { category: "conflict", status: 409, reason: "backup_invalid", retry: "none", effect: "not_started" } });

/** Whether a restore failed with exactly that refusal as its last line and answered nothing. An earlier line names the request's key. */
export function copyRefused({ status, stdout, stderr }) {
  if (status !== 1 || stdout !== "") return false;
  try { return isDeepStrictEqual(JSON.parse(stderr.trimEnd().split("\n").at(-1)), COPY_REFUSED); } catch { return false; }
}

/** `value` holds every given field with exactly that value. */
const holds = (value, fields) => value !== null && typeof value === "object" && Object.entries(fields).every(([key, field]) => value[key] === field);
const restoreArguments = tree => ["backup", "restore", tree.path, "--confirm", "replace-entire-installation"];

/** A new private directory below the root and outside every instance. */
async function privateDirectory(ctx, prefix) {
  try { return await mkdtemp(join(ctx.root, prefix)); } catch { throw new Error("archive: backup directory could not be created"); }
}

/** One offline restore into a new instance. It answers with a verified request that names no catalogued copy. `problem` is a literal. */
async function restore(ctx, pkg, name, tree, problem) {
  const instance = await ctx.instance(name);
  const answer = await client(ctx, pkg, instance).json(restoreArguments(tree), problem);
  check(holds(answer, { state: "verified", backupId: null }), `${problem} was not verified`);
  return instance;
}

/** Row 3: a copy the provisional build made of its schema 64 and accepts itself. The candidate refuses it and writes nothing. */
async function checkProvisionalCopy(ctx, upgraded) {
  const path = join(await privateDirectory(ctx, "provisional-backup-"), "copy");
  const made = await client(ctx, "provisional", upgraded).json(["backup", "create", path], "provisional backup");
  check(holds(made, { state: "succeeded", error: null }), "provisional backup did not succeed");
  const tree = await readTree(ctx, path, CANDIDATE_SCHEMA);
  const own = await restore(ctx, "provisional", "own-64", tree, "provisional restore of its own backup");
  check(isDeepStrictEqual(await ctx.read(own, databaseContents), await ctx.read(upgraded, databaseContents)), "provisional backup holds another database");

  const refused = await ctx.instance("refused-64");
  check(copyRefused(await ctx.run("candidate", refused, restoreArguments(tree))), "candidate did not refuse the provisional backup as an invalid copy");
  // So neither a database nor a request record nor a journal.
  check(isDeepStrictEqual(await ctx.files(refused), {}), "refused restore left files");
  return tree;
}

/** What a quarantine ends, and the registry and marker beside it. No stored secret leaves this function. */
function authority(db) {
  const count = source => db.prepare(`SELECT count(*) AS n FROM ${source}`).get().n, { registry, marker } = observe(db);
  const policy = parse(db.prepare("SELECT value_json AS text FROM controller_settings WHERE key='authentication'").get()?.text, "authentication policy is unreadable");
  return {
    registry, marker, mode: policy.mode, token: policy.token !== null,
    credentials: count("principal_credentials"), active: count("principal_credentials WHERE status <> 'revoked' OR revoked_at IS NULL"),
    activeGrants: count("knowledge_project_grants WHERE revoked_at IS NULL"),
    quarantines: count("controller_audit_events WHERE event_type='authentication.security_quarantined'"),
  };
}

/** The protected resume of the restored installation: every old credential ends, and the frozen steps run with the upgrade pending. */
async function resumeFence(ctx, instance, candidate) {
  const before = await ctx.read(instance, authority);
  checkRegistry(before.registry, FENCED_SCHEMA, "restored backup");
  check(before.active > 0 && before.token, "restored backup holds no credential to end");
  const fence = await candidate.json(["auth", "fence", "inspect"], "restored fence inspection");
  check(holds(fence, { code: "security_fence_recovery_required", trusted: false, establishmentAllowed: false, schemaVersion: FENCED_SCHEMA, nextStep: "auth fence resume" })
    && HASH.test(fence.preflight), "restored fence is not in its expected state");
  const resumed = await candidate.json(["auth", "fence", "resume", "--expect", fence.preflight, "--mode", "token"], "restored fence resume");
  check(holds(resumed, { code: "security_fence_current", trusted: true, changed: true, quarantined: true, schemaVersion: CANDIDATE_SCHEMA, nextStep: "upgrade inspect" }),
    "restored fence was not resumed");

  const after = await ctx.read(instance, authority);
  checkRegistry(after.registry, CANDIDATE_SCHEMA, "resumed backup");
  check(isDeepStrictEqual(after.marker, [{ singleton: 1, state: "pending", plan_hash: null }]), "resumed backup has no pending upgrade");
  check(holds(after, { mode: "token", token: false, credentials: before.credentials, active: 0, activeGrants: 0, quarantines: before.quarantines + 1 }),
    "resume left an old credential or grant");
}

async function storedPlan(instance) {
  const path = join(instance.data, "state.sqlite3.upgrade", "plan.json"), unreadable = "pending plan file is unreadable";
  let text = null;
  try { const file = await lstat(path); if (file.isFile() && file.nlink === 1 && file.size <= PLAN_BYTES) text = await readFile(path, "utf8"); } catch { /* Refused below. */ }
  check(text !== null, unreadable);
  return parse(text, unreadable);
}

/** The rest of the upgrade after the resume: a plan without a schema step, exactly that plan applied, and a current database. */
async function applyPending(ctx, instance, candidate) {
  const plan = await candidate.json(["upgrade", "inspect"], "pending upgrade inspection");
  check(holds(plan, { state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: CANDIDATE_SCHEMA, target: CANDIDATE_SCHEMA, marker: "pending", appliedPlan: null })
    && HASH.test(plan.planHash), "candidate proposed no pending upgrade");
  // The candidate itself checks on apply that the hash is the one of this content.
  const stored = await storedPlan(instance);
  check(stored?.sha256 === plan.planHash && holds(stored.payload, { source: CANDIDATE_SCHEMA, target: CANDIDATE_SCHEMA }), "pending plan file is another plan");
  check(isDeepStrictEqual(stored.payload.steps, []), "pending plan holds a schema step");

  const directory = await privateDirectory(ctx, "backup-");
  const applied = await candidate.json(["upgrade", "apply", "--expect", plan.planHash, "--backup-dir", directory], "pending upgrade");
  check(holds(applied, { state: "current", alreadyApplied: false, planHash: plan.planHash, planRemoved: true, schemaVersion: CANDIDATE_SCHEMA }), "candidate did not apply the pending plan");
  const misplaced = "pending upgrade backup is not in its directory", { backup } = applied;
  check(typeof backup === "string" && dirname(backup) === directory && preUpgrade(CANDIDATE_SCHEMA).test(basename(backup)), misplaced);
  let names;
  try { names = await readdir(directory); } catch { throw new Error(`archive: ${misplaced}`); }
  check(isDeepStrictEqual(names, [basename(backup)]), misplaced);
  await readTree(ctx, backup, CANDIDATE_SCHEMA);
  await confirmCurrent(ctx, instance, plan.planHash);
}

/**
 * `upgraded` is a stopped instance that the provisional build took from a 0.2.0 schema 49 to its own 64, `preBackup` the
 * absolute path of the backup that upgrade took, and `before` the `databaseContents` of the instance before the
 * provisional build touched it. The seed needs an active credential and an installation token, or nothing could end.
 *
 * The provisional build copies `upgraded`, which adds its own record of the request there, and restores that copy itself.
 * Returns the stopped instance that the candidate restored from `preBackup`, resumed and upgraded.
 */
export async function checkBackups(ctx, upgraded, preBackup, before) {
  const released = await readTree(ctx, preBackup, FENCED_SCHEMA);
  check(preUpgrade(FENCED_SCHEMA).test(basename(preBackup)), "provisional upgrade backup has another origin");
  const provisional = await checkProvisionalCopy(ctx, upgraded);

  const instance = await restore(ctx, "candidate", "restored-49", released, "candidate restore of the released backup");
  check(isDeepStrictEqual(await ctx.read(instance, databaseContents), before), "restored database differs from the one before the provisional upgrade");
  const candidate = client(ctx, "candidate", instance);
  await resumeFence(ctx, instance, candidate);
  await applyPending(ctx, instance, candidate);

  for (const tree of [provisional, released]) check(isDeepStrictEqual(await treeDigests(tree.path), tree.files), "a restore changed its backup");
  return instance;
}
