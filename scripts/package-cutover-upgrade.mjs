// The operator's explicit path from a released database to the candidate, with the installed candidate only. Shared by
// the cutover cases. Every failure is fixed text; no answer, path, hash or identifier reaches a message.
import { createHash } from "node:crypto";
import { lstat, mkdtemp, readdir, readFile, realpath, writeFile } from "node:fs/promises";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { CANDIDATE_SCHEMA, FENCED_SCHEMA, PRE_FENCE_SCHEMA, transitionSteps } from "./package-cutover-manifest.mjs";

const HASH = /^[0-9a-f]{64}$/, UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}";
const DATABASE = "state.sqlite3";
/** The candidate's own bound on a plan file and on a backup manifest. */
const JSON_BYTES = 8 * 1024 * 1024;
/**
 * What the first fence inspection must report, by source schema. Anything else is refused and never recovered here: a
 * resume would hide a fence that no longer recognises its installation. `marker` is the upgrade marker at the plan.
 */
const SOURCES = new Map([
  [PRE_FENCE_SCHEMA, { code: "security_fence_establishment_required", trusted: false, establishmentAllowed: true, nextStep: "auth fence establish", marker: "pending" }],
  [FENCED_SCHEMA, { code: "security_fence_current", trusted: true, establishmentAllowed: false, nextStep: "upgrade inspect", marker: "absent" }],
]);

const sha256Of = bytes => createHash("sha256").update(bytes).digest("hex");
/** The text whose digest names a plan: compact JSON with every object's keys in code unit order. */
export function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value === null || typeof value !== "object") return JSON.stringify(value);
  return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(",")}}`;
}

/** The entry itself, never what a link points to; null when there is none. */
async function entry(path, problem) {
  try { return await lstat(path); } catch (error) { if (error?.code === "ENOENT") return null; throw new Error(`archive: ${problem}`); }
}
export async function readJson(path, problem) {
  const file = await entry(path, problem);
  check(file?.isFile() && file.nlink === 1 && file.size <= JSON_BYTES, problem);
  let text;
  try { text = await readFile(path, "utf8"); } catch { throw new Error(`archive: ${problem}`); }
  return parse(text, problem);
}

/** The instance's real data directory with its database, strictly below the real private root. */
async function checkInstance(ctx, instance) {
  let real = false;
  try { real = isAbsolute(ctx.root) && await realpath(ctx.root) === ctx.root && await realpath(instance.data) === instance.data; }
  catch { /* Refused below, without the path. */ }
  const inside = real ? relative(ctx.root, instance.data) : "";
  check(inside && inside !== ".." && !inside.startsWith(`..${sep}`) && !isAbsolute(inside), "upgrade instance is not below the private root");
  check((await entry(join(instance.data, DATABASE), "upgrade instance has no database"))?.isFile(), "upgrade instance has no database");
}

/** A new private directory for one backup, below the root and outside every instance. */
export async function backupDirectory(ctx) {
  try { return await mkdtemp(join(ctx.root, "backup-")); } catch { throw new Error("archive: backup directory could not be created"); }
}
/** The one backup the candidate wrote into `directory`: its generated name, its own manifest and its database bytes. */
export async function checkBackup(path, directory, kind, schema) {
  const problem = `candidate ${kind} backup is not in its directory`;
  check(typeof path === "string" && dirname(path) === directory && new RegExp(`^${kind}-v${schema}-${UUID}$`).test(basename(path)), problem);
  const tree = await entry(path, problem);
  check(tree?.isDirectory() && (tree.mode & 0o077) === 0, problem);
  let entries;
  try { entries = await readdir(directory); } catch { throw new Error(`archive: ${problem}`); }
  check(isDeepStrictEqual(entries, [basename(path)]), `candidate left other entries beside its ${kind} backup`);
  const unreadable = `candidate ${kind} backup does not match its manifest`;
  const manifest = await readJson(join(path, "manifest.json"), unreadable), stored = join(path, DATABASE);
  check(manifest?.formatVersion === 1 && manifest.database?.file === DATABASE, unreadable);
  check(manifest.database.schemaVersion === schema, `candidate ${kind} backup has another schema`);
  const file = await entry(stored, unreadable);
  check(file?.isFile() && file.nlink === 1 && file.size === manifest.database.size, unreadable);
  let bytes;
  try { bytes = await readFile(stored); } catch { throw new Error(`archive: ${unreadable}`); }
  check(sha256Of(bytes) === manifest.database.sha256, unreadable);
  return path;
}

/** One candidate command that must succeed, as its JSON answer. `name` is a literal of this file. */
async function maintain(ctx, instance, name, args) {
  const { status, stdout } = await ctx.run("candidate", instance, args);
  check(status === 0, `candidate ${name} failed`);
  const answer = parse(stdout, `candidate ${name} returned no JSON`);
  check(answer !== null && typeof answer === "object", `candidate ${name} returned no JSON`);
  return answer;
}

/** `upgrade inspect` on a finished database: current, complete, with the plan it records, or null on a fresh one. */
export async function confirmCurrent(ctx, instance, appliedPlan) {
  const after = await maintain(ctx, instance, "upgrade confirmation", ["upgrade", "inspect"]);
  check(after.state === "current" && after.nextStep === "none", "candidate database is not current");
  check(after.schemaVersion === CANDIDATE_SCHEMA && after.target === CANDIDATE_SCHEMA, "current database has another schema");
  check(after.marker === "complete" && after.appliedPlan === appliedPlan, "current database records another plan");
  check(after.planHash === undefined, "current database was offered a plan");
}

/** The stored plan is the one inspect named, by its content, and holds exactly the literal steps from `source`. Returns its payload. */
export async function checkPlan(path, planHash, source) {
  const plan = await readJson(path, "candidate plan file is unreadable");
  check(plan?.sha256 === planHash && sha256Of(canonical(plan.payload)) === planHash, "candidate plan file is another plan");
  const { kind, format, source: from, target, steps } = plan.payload;
  check(kind === "worktree-control/upgrade-plan" && format === 2, "candidate plan has another format");
  check(from === source && target === CANDIDATE_SCHEMA, "candidate plan has another source or target");
  check(isDeepStrictEqual(steps, transitionSteps(source)), "candidate plan has other steps");
  return plan.payload;
}

/** A mapping names one link to accept and the one other registration, which must get a new project. */
function checkRequest({ accept, create }) {
  check([accept?.registrationId, accept?.projectId, create].every(id => typeof id === "string" && id.length > 0) && accept.registrationId !== create,
    "upgrade mapping is not one link and one new project");
}
/** The operator's decision in a new private file below the root, outside every instance: the one accepted link. */
async function writeDecisions(ctx, { accept: { registrationId, projectId } }) {
  try {
    const file = join(await mkdtemp(join(ctx.root, "decisions-")), "decisions.json");
    await writeFile(file, JSON.stringify({ links: [{ registrationId, projectId }] }), { mode: 0o600, flag: "wx" });
    return file;
  } catch { throw new Error("archive: decisions file could not be created"); }
}
/**
 * What the operator approves with the plan's hash: the stored plan holds the printed decisions and review, exactly the
 * one link is accepted, and the only other registration gets the only new project. Returns that project's identifier.
 */
function checkMapping(answer, payload, { accept, create }) {
  check(isDeepStrictEqual(payload.decisions, answer.decisions) && isDeepStrictEqual(payload.review, answer.review), "candidate plan file holds another review");
  const { mapping: decided, ...others } = answer.decisions ?? {}, { registrationId, projectId } = accept;
  check(isDeepStrictEqual(decided, { links: [{ registrationId, projectId }], bindings: [], isolate: { registrations: [], remoteIdentities: [] } }), "candidate normalized another mapping decision");
  check(Object.values(others).every(each => isDeepStrictEqual(each, {})), "candidate normalized a decision nobody made");

  const { registrations, remoteIdentities, projects, newProjects } = answer.review?.mapping ?? {};
  check([registrations, remoteIdentities, projects, newProjects].every(Array.isArray), "candidate mapping review is unreadable");
  const linked = registrations.find(row => row?.id === registrationId), other = registrations.find(row => row?.id === create);
  check(registrations.length === 2 && linked && other && remoteIdentities.length === 0, "candidate review maps other subjects");
  check(isDeepStrictEqual(linked.outcome, { projectId, basis: "accepted_link", created: false, existing: true })
    && linked.link?.projectId === projectId && linked.link.accepted === true && linked.nomination === null, "candidate review does not accept the link");
  const created = other.outcome?.projectId;
  check(typeof created === "string" && new RegExp(`^${UUID}$`).test(created) && created !== projectId
    && isDeepStrictEqual(other.outcome, { projectId: created, basis: "created_project", created: true, existing: false })
    && other.link === null && other.nomination === null, "candidate review creates no project for the other registration");
  const [fresh] = newProjects, [joined] = projects;
  check(newProjects.length === 1 && fresh?.id === created && isDeepStrictEqual(fresh.createdFor, { kind: "registration", id: create })
    && isDeepStrictEqual(fresh.registrations, [create]) && isDeepStrictEqual(fresh.remoteIdentities, []), "candidate review creates other projects");
  check(projects.length === 1 && joined?.id === projectId && isDeepStrictEqual(joined.registrations, [{ id: registrationId, plan: true, journal: false, present: true }])
    && isDeepStrictEqual(joined.remoteIdentities, []), "candidate review joins other projects");

  // The acts are what apply executes. The name a created project gets is not compared here.
  const acts = kind => Array.isArray(payload.acts) ? payload.acts.filter(act => act?.kind === kind).map(act => act.payload) : [];
  const creations = acts("create_project"), attached = acts("attach_registration"), attachment = id => attached.find(act => act?.registrationId === id);
  check(creations.length === 1 && creations[0]?.projectId === created && attached.length === 2 && acts("map_remote_identity").length === 0
    && isDeepStrictEqual(attachment(registrationId), { registrationId, projectId, basis: "accepted_link" })
    && isDeepStrictEqual(attachment(create), { registrationId: create, projectId: created, basis: "created_project" }), "candidate plan has other mapping acts");
  return created;
}

/**
 * Takes a stopped `instance` written by a release with `sourceSchema` (28 without a fence, 49 with a trusted one) to
 * the candidate: the expected fence, the inspected plan, exactly that plan applied, and its confirmation. An unexpected
 * state stops the run. The establishment already runs the schema steps, so from 28 the plan starts at the candidate's
 * schema and holds none; from 49 it holds all 15.
 *
 * Without `mapping` the operator decides nothing: no link is accepted and every registration gets a new project. With
 * `{ accept: { registrationId, projectId }, create }` the inspection reads that one link from a decisions file, and the
 * plan is applied only if it accepts exactly this link and creates exactly one project, for the registration `create`.
 *
 * `verifyPlan(plan, payload)` is a case's own check of the inspected plan: the printed answer and the stored payload,
 * which passed the checks above. It is awaited before anything is applied, and its failure ends the upgrade there.
 *
 * Returns the absolute paths of the candidate's own backups, outside the instance and each alone in a private directory
 * below the root (`establishmentBackup` is null from 49), and how long the apply took; with `mapping` also
 * `createdProject`, the identifier of the new project the applied plan names.
 */
export async function upgrade(ctx, instance, sourceSchema, mapping = null, verifyPlan = null) {
  const expected = SOURCES.get(sourceSchema);
  check(expected, "unsupported upgrade source schema");
  if (mapping !== null) checkRequest(mapping);
  await checkInstance(ctx, instance);

  const fence = await maintain(ctx, instance, "fence inspection", ["auth", "fence", "inspect"]);
  check(fence.schemaVersion === sourceSchema, "source database has another schema");
  check(["code", "trusted", "establishmentAllowed", "nextStep"].every(key => fence[key] === expected[key]), "source fence is not in its expected state");
  let establishmentBackup = null, planned = sourceSchema;
  if (expected.establishmentAllowed) {
    check(HASH.test(fence.preflight), "candidate fence inspection has no preflight");
    const directory = await backupDirectory(ctx);
    const settled = await maintain(ctx, instance, "fence establish", ["auth", "fence", "establish", "--expect", fence.preflight, "--backup-dir", directory]);
    check(settled.code === "security_fence_current" && settled.trusted === true && settled.changed === true && settled.quarantined === false, "candidate fence is not trusted");
    check(settled.schemaVersion === CANDIDATE_SCHEMA && settled.nextStep === "upgrade inspect", "candidate establishment has another outcome");
    establishmentBackup = await checkBackup(settled.backup, directory, "pre-establishment", sourceSchema);
    planned = CANDIDATE_SCHEMA;
  }

  const decisions = mapping === null ? [] : ["--decisions", await writeDecisions(ctx, mapping)];
  const plan = await maintain(ctx, instance, "upgrade inspection", ["upgrade", "inspect", ...decisions]);
  check(plan.state === "upgrade_needed" && plan.nextStep === "upgrade apply" && HASH.test(plan.planHash), "candidate proposed no upgrade");
  check(plan.schemaVersion === planned && plan.target === CANDIDATE_SCHEMA, "candidate proposal has another source or target");
  check(plan.marker === expected.marker && plan.appliedPlan === null, "candidate proposal has another marker");
  const planFile = join(instance.data, `${DATABASE}.upgrade`, "plan.json");
  const payload = await checkPlan(planFile, plan.planHash, planned);
  const decided = mapping === null ? {} : { createdProject: checkMapping(plan, payload, mapping) };
  if (verifyPlan !== null) await verifyPlan(plan, payload);

  const directory = await backupDirectory(ctx), started = performance.now();
  const applied = await maintain(ctx, instance, "upgrade", ["upgrade", "apply", "--expect", plan.planHash, "--backup-dir", directory]);
  const applyMs = Math.round(performance.now() - started);
  check(applied.state === "current" && applied.alreadyApplied === false && applied.planHash === plan.planHash, "candidate did not apply the plan");
  check(applied.schemaVersion === CANDIDATE_SCHEMA, "candidate applied another schema");
  const backup = await checkBackup(applied.backup, directory, "pre-upgrade", planned);
  check(applied.planRemoved === true && await entry(planFile, "candidate plan file is unreadable") === null, "candidate left the applied plan");
  await confirmCurrent(ctx, instance, plan.planHash);
  return { backup, establishmentBackup, applyMs, ...decided };
}
