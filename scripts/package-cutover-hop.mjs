// Row 12 of the installed package: a 0.1.x installation taken straight to the candidate against the same installation
// taken through 0.2.0 first. Steps 29 to 49 run in the candidate on one path and in 0.2.0 on the other, among them the
// one that derives the run summaries with live code, so both must store the same rows. Installed CLIs do all the writing.
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, checkSame, contentOf, parse, readBundle, summary } from "./package-archive-compare.mjs";
import { compareDatabases, observe, rowsOf, textOf } from "./package-cutover-rows.mjs";
import { RUNS, seedInstallation } from "./package-cutover-seed.mjs";
import { upgrade } from "./package-cutover-upgrade.mjs";

/** The schemas as literals: read from a package, they would only agree with themselves. */
const SEED_SCHEMA = 28, HOP_SCHEMA = 49, CANDIDATE_SCHEMA = 64;
const HASH = /^[0-9a-f]{64}$/;

const text = value => `text:${value}`, integer = value => value === null ? "null" : `integer:${value}`;
const sorted = (observed, table, key) => rowsOf(observed, table).sort((a, b) => a[key] < b[key] ? -1 : 1);
/** The summary tables as one value. */
const summariesOf = observed => ({ rows: sorted(observed, "test_run_summaries", "run_id"), coverage: sorted(observed, "test_summary_coverage", "project_id") });

function checkSchema(observed, schema, problem) {
  const versions = rowsOf(observed, "schema_migrations").map(row => row.version);
  check(versions.length === schema && versions.includes(integer(schema)), problem);
}

/** The seed before any fence: its schema, no summary of any kind and the ten finished runs with their outcomes. */
export function checkSeed(observed, { registrations, runs }) {
  checkSchema(observed, SEED_SCHEMA, "hop seed has another schema");
  check(!observed.tables.some(({ name }) => name === "test_run_summaries" || name === "test_summary_coverage"), "hop seed already holds summaries");
  const stored = new Map(rowsOf(observed, "test_runs").map(row => [row.id, row]));
  check(stored.size === RUNS.length && runs.length === RUNS.length, "hop seed holds another number of runs");
  for (const [index, expected] of RUNS.entries()) {
    const row = stored.get(text(runs[index]));
    check(row?.project_id === text(registrations[expected.repository]) && row.phase === text(expected.phase) && row.finished_at !== "null", "hop seed stored another run");
    // The exit code of a cancelled run depends on how npm answers the signal. It is compared between the paths.
    check(expected.phase === "cancelled" || row.exit_code === integer(expected.exitCode), "hop seed stored another exit code");
  }
}

/** One summary per run of the seed, with that run's own values, and one coverage row per registration with their sums. */
export function checkSummaries(observed, seed, registrations) {
  const { rows, coverage } = summariesOf(observed), runs = new Map(rowsOf(seed, "test_runs").map(row => [row.id, row]));
  check(rows.length === RUNS.length && rows.length === runs.size, "database lacks run summaries");
  const totals = new Map();
  let bytes = 0;
  for (const row of rows) {
    const run = runs.get(row.run_id), stored = textOf(row.summary_json, "run summary is unreadable"), size = Buffer.byteLength(stored), value = parse(stored, "run summary is unreadable");
    check(run && row.project_id === run.project_id && row.queued_at === run.queued_at && row.terminal === "integer:1" && row.bytes === integer(size), "run summary row differs from its run");
    check(text(value?.runId) === run.id && text(value.projectId) === run.project_id && text(value.phase) === run.phase
      && integer(value.exitCode) === run.exit_code && text(value.finishedAt) === run.finished_at && text(value.presetId) === run.preset_id, "run summary differs from its run");
    const total = totals.get(row.project_id) ?? { records: 0, bytes: 0 };
    totals.set(row.project_id, { records: total.records + 1, bytes: total.bytes + size });
    bytes += size;
  }
  check(coverage.length === Object.keys(registrations).length && totals.size === coverage.length, "database lacks summary coverage");
  for (const row of coverage) {
    const total = totals.get(row.project_id);
    check(total && row.records === integer(total.records) && row.bytes === integer(total.bytes) && row.evicted === "integer:0" && row.last_pruned_at === "null", "summary coverage differs from its summaries");
  }
  return { rows: rows.length, coverage: coverage.length, bytes };
}

/** The operator's decision on both paths: `alpha` keeps the project it is linked to, and `beta` has none to keep. */
export const mappingOf = ({ projects, registrations }) => ({ accept: { registrationId: registrations.alpha, projectId: projects.rich }, create: registrations.beta });

/**
 * What the decision left in the database: `alpha` in the project of its accepted link, `beta` in the new project the
 * applied plan named, one journal row of this plan for each, and no other registration, project or remote identity.
 */
export function checkMapping(observed, seed, { projects, registrations }, createdProject) {
  check(typeof createdProject === "string" && createdProject.length > 0, "upgrade named no created project");
  const stored = rowsOf(observed, "projects"), alpha = text(registrations.alpha), beta = text(registrations.beta), rich = text(projects.rich), created = text(createdProject);
  check(stored.length === 2 && isDeepStrictEqual(new Map(stored.map(row => [row.id, row.parent_project_id])), new Map([[alpha, rich], [beta, created]])), "registrations have other parents than decided");
  check(rowsOf(observed, "remote_project_identities").length === 0, "upgrade mapped a remote identity");
  const known = rowsOf(seed, "knowledge_projects").map(row => row.id), now = rowsOf(observed, "knowledge_projects").map(row => row.id);
  check(!known.includes(created) && isDeepStrictEqual(now.sort(), [...known, created].sort()), "upgrade left other projects than decided");
  const journal = rowsOf(observed, "project_mapping_journal"), [marker] = rowsOf(observed, "upgrade_marker"), incarnations = new Map(stored.map(row => [row.id, row.incarnation]));
  check(journal.length === 2 && isDeepStrictEqual(new Map(journal.map(row => [row.subject_id, [row.subject_kind, row.project_id, row.basis]])),
    new Map([[alpha, ["text:registration", rich, "text:accepted_link"]], [beta, ["text:registration", created, "text:created_project"]]])), "mapping journal records another decision");
  check(journal.every(row => row.plan_hash === marker?.plan_hash && row.subject_incarnation === incarnations.get(row.subject_id) && row.subject_incarnation !== "integer:0"), "mapping journal records another run");
}

/** 0.2.0 fences the stopped copy with its own steps. Its establishment takes no backup directory. */
async function establishThrough020(ctx, instance) {
  const answer = async (name, args) => {
    const { status, stdout } = await ctx.run("0.2.0", instance, args);
    check(status === 0, `release ${name} failed`);
    return parse(stdout, `release ${name} returned no JSON`);
  };
  const fence = await answer("fence inspection", ["auth", "fence", "inspect"]);
  check(fence?.code === "security_fence_establishment_required" && fence.trusted === false && fence.establishmentAllowed === true
    && fence.schemaVersion === SEED_SCHEMA && HASH.test(fence.preflight), "release fence is not in its expected state");
  const settled = await answer("fence establish", ["auth", "fence", "establish", "--expect", fence.preflight]);
  check(settled?.code === "security_fence_current" && settled.trusted === true && settled.changed === true && settled.quarantined === false, "release fence is not trusted");
}

/** The candidate's own export of a project from a stopped database, read back from disk. */
async function exported(ctx, instance, projectId, name) {
  const directory = join(ctx.root, "transfers", name);
  const { status, stdout } = await ctx.run("candidate", instance, ["transfer", "export", projectId, directory]);
  check(status === 0, "candidate project export failed");
  const bundle = await readBundle(directory);
  check(isDeepStrictEqual(parse(stdout, "candidate project export returned no JSON"), summary(bundle)), "candidate project export answered another result");
  check(bundle.manifest.projectId === projectId && bundle.manifest.formatVersion === 1 && bundle.manifest.schemaVersion === CANDIDATE_SCHEMA, "candidate project export has another format");
  return bundle;
}
/** A project the upgrade created, without its random identifier and its own instant, both checked first. */
function createdContent(bundle, at) {
  const { project, ...rest } = contentOf(bundle);
  check(project.created_at === at && project.updated_at === at, "created project has another instant");
  return { ...rest, project: { ...project, id: null, created_at: null, updated_at: null } };
}
/** The Knowledge project the upgrade created for `beta`, the registration the seed left without a link. */
function createdFor(observed, registrations) {
  const parent = id => rowsOf(observed, "projects").find(row => row.id === text(id))?.parent_project_id;
  return textOf(parent(registrations.beta), "registration has no created project");
}

async function compareExports(ctx, lanes, { projects, registrations }) {
  try { await mkdir(join(ctx.root, "transfers"), { mode: 0o700 }); } catch { throw new Error("archive: export directory could not be created"); }
  let count = 0, records = null;
  const both = async (name, id) => {
    const bundles = [];
    for (const lane of lanes) bundles.push(await exported(ctx, lane.instance, id(lane), `${lane.instance.name}-${name}`));
    count += bundles.length;
    return bundles;
  };
  for (const [name, projectId] of Object.entries(projects)) {
    const [direct, hop] = await both(name, () => projectId);
    checkSame(direct, hop, "project export differs between the paths");
    // Byte for byte as well: the order of rows and keys is part of an export.
    check(direct.manifest.data.sha256 === hop.manifest.data.sha256, "project export bytes differ between the paths");
    if (name === "rich") records = summary(direct).counts;
  }
  check(["threads", "replies", "tasks", "memories", "relations", "attachments", "history"].every(key => records?.[key] > 0), "exported project lacks records");
  const created = await both("created", lane => createdFor(lane.observed, registrations));
  const contents = created.map((bundle, index) => createdContent(bundle, textOf(rowsOf(lanes[index].observed, "upgrade_marker")[0].changed_at, "upgrade marker has no instant")));
  check(isDeepStrictEqual(contents[0], contents[1]) && created.every(({ objects }) => objects.size === 0), "created project export differs between the paths");
  return { count, records };
}

/** The comparison as the report holds it. Two numbers stand for the per-column map, which would exceed the output limit. */
export function reportedComparison({ allowances, ...compared }) {
  const cells = Object.values(allowances);
  return { ...compared, allowanceColumns: cells.length, allowanceCells: cells.reduce((sum, count) => sum + count, 0) };
}

/**
 * Seeds `baseline` ("0.1.0" or "0.1.1"), copies the stopped installation twice and compares what the two paths leave:
 * the catalogue, every row of every table and the exports. Returns counters, timings and fixed versions only.
 */
export async function checkHop(ctx, baseline) {
  check(baseline === "0.1.0" || baseline === "0.1.1", "hop case needs a 0.1 baseline");
  const seed = await ctx.instance("seed"), seeded = await seedInstallation(ctx, baseline, seed);
  const before = await ctx.read(seed, observe);
  checkSeed(before, seeded);
  const direct = await ctx.clone(seed, "direct"), hop = await ctx.clone(seed, "hop"), files = await ctx.files(seed);
  for (const copy of [direct, hop]) check(isDeepStrictEqual(await ctx.files(copy), files), "copy of the hop seed differs");

  await establishThrough020(ctx, hop);
  const between = await ctx.read(hop, observe);
  checkSchema(between, HOP_SCHEMA, "release established another schema");
  checkSummaries(between, before, seeded.registrations);

  const mapping = mappingOf(seeded);
  const hopped = await upgrade(ctx, hop, HOP_SCHEMA, mapping), straight = await upgrade(ctx, direct, SEED_SCHEMA, mapping);
  check(straight.establishmentBackup !== null && hopped.establishmentBackup === null, "paths took other backups");
  // Read before the exports, which open the databases again.
  const lanes = [{ instance: direct, observed: await ctx.read(direct, observe), source: CANDIDATE_SCHEMA }, { instance: hop, observed: await ctx.read(hop, observe), source: HOP_SCHEMA }];
  for (const { observed } of lanes) checkSchema(observed, CANDIDATE_SCHEMA, "path ended at another schema");
  // What 0.2.0 derived is still what the hop path stores, so the comparison below sets its code against the candidate's.
  check(isDeepStrictEqual(summariesOf(lanes[1].observed), summariesOf(between)), "candidate rewrote the run summaries");
  const summaries = lanes.map(({ observed }) => checkSummaries(observed, before, seeded.registrations));
  check(isDeepStrictEqual(summariesOf(lanes[0].observed), summariesOf(lanes[1].observed)), "run summaries differ between the paths");
  for (const [index, { createdProject }] of [straight, hopped].entries()) checkMapping(lanes[index].observed, before, seeded, createdProject);
  const compared = compareDatabases({ seed: before, direct: lanes[0], hop: lanes[1] });
  check(compared.created === 1, "upgrade created another number of projects");
  const exports = await compareExports(ctx, lanes, seeded);
  check(isDeepStrictEqual(await ctx.files(seed), files), "hop seed changed after its copies");

  const phases = Object.fromEntries(["passed", "failed", "cancelled"].map(phase => [phase, RUNS.filter(run => run.phase === phase).length]));
  return {
    baseline, via: "0.2.0", schemas: [SEED_SCHEMA, HOP_SCHEMA, CANDIDATE_SCHEMA], runs: phases, summaries: summaries[0], compared: reportedComparison(compared),
    exports: exports.count, records: exports.records, applyMs: { direct: straight.applyMs, hop: hopped.applyMs },
  };
}
