// The schema proof of the cutover acceptance: databases that installed releases and the installed candidate wrote are
// read, compared with literals and with a reference built in memory from the source, and upgraded by the candidate.
// Nothing here writes to an installed database. Every failure is fixed text: a difference is never printed.
import { readFile } from "node:fs/promises";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { CANDIDATE_SCHEMA, expectedRegistry, FENCED_SCHEMA, PRE_FENCE_SCHEMA, REBUILT_TABLES, RECORDED_STEPS, REQUIRED_INDEXES, transitionSteps } from "./package-cutover-manifest.mjs";
import { confirmCurrent, upgrade } from "./package-cutover-upgrade.mjs";

/** The releases with the schema each must have written, and the names of their instances. */
const LINEAGES = Object.freeze([
  { pkg: "0.1.0", name: "schema-010", schema: PRE_FENCE_SCHEMA },
  { pkg: "0.1.1", name: "schema-011", schema: PRE_FENCE_SCHEMA },
  { pkg: "0.2.0", name: "schema-020", schema: FENCED_SCHEMA },
]);

/** The whole catalogue and the registry of an open database, as plain values. Reads only. */
export function observe(database) {
  const catalogue = database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all()
    .map(({ type, name, tbl_name, sql }) => ({ type, name, tbl_name, sql }));
  const registry = database.prepare("SELECT version,name,checksum FROM schema_migrations ORDER BY version").all()
    .map(({ version, name, checksum }) => ({ version, name, checksum }));
  const marker = catalogue.some(object => object.type === "table" && object.name === "upgrade_marker")
    ? database.prepare("SELECT singleton,state,plan_hash FROM upgrade_marker").all().map(row => ({ ...row })) : null;
  return { catalogue, registry, marker };
}

/** Text as the released recognition compares it: an older release indented the same statement differently. */
const unspaced = object => ({ ...object, sql: object.sql?.replace(/\s+/g, "").toLowerCase() ?? null });
const key = object => `${object.type} ${object.name}`;
/**
 * Requires the same objects in both catalogues, each with the same text without white space, and with exactly the same
 * text where `exact` says so. Returns how many objects differ in their white space or letter case only.
 */
export function compareCatalogues(actual, expected, exact, label) {
  check(expected.length > 0 && isDeepStrictEqual(actual.map(key), expected.map(key)), `${label} catalogue has other objects`);
  check(isDeepStrictEqual(actual.map(unspaced), expected.map(unspaced)), `${label} catalogue has another definition`);
  const respaced = expected.filter((object, index) => object.sql !== actual[index].sql);
  check(!respaced.some(exact), `${label} catalogue has another exact text`);
  return respaced.length;
}
const everyObject = () => true, noObject = () => false;
/** What the transition creates or rebuilds, and every trigger: one exact text from every lineage. `before` is schema 49. */
export function ofTransition(before) {
  const known = new Set(before.map(key)), rebuilt = new Set(REBUILT_TABLES);
  return object => object.type === "trigger" || !known.has(key(object)) || (object.type === "table" && rebuilt.has(object.name));
}

export function checkRegistry(registry, schema, label) {
  check(isDeepStrictEqual(registry, expectedRegistry(schema)), `${label} registry differs from the frozen steps`);
}
export function checkIndexes(catalogue, label) {
  const indexes = new Map(catalogue.filter(object => object.type === "index").map(object => [object.name, object.sql]));
  for (const { name, sql, unique } of REQUIRED_INDEXES) {
    const stored = indexes.get(name);
    check(typeof stored === "string" && (sql === undefined ? stored.startsWith(unique ? "CREATE UNIQUE INDEX " : "CREATE INDEX ") : stored === sql), `${label} lacks a required index`);
  }
}
/** The one marker row: complete, with the hash of an applied plan, or without one on a fresh installation. */
export function checkMarker(marker, fresh, label) {
  check(Array.isArray(marker) && marker.length === 1 && marker[0].singleton === 1 && marker[0].state === "complete", `${label} upgrade marker is not complete`);
  check(fresh ? marker[0].plan_hash === null : /^[0-9a-f]{64}$/.test(marker[0].plan_hash), `${label} upgrade marker records another plan`);
}

/**
 * The catalogues of schema 28 and 49 as the source defines them, built in memory and never from an installed file. The
 * only place that loads the source; it needs the process to run with tsx. Schema 28 is the historical fixture of
 * `schema-freeze-parity.test.ts`: the frozen schema 26, then what the released steps 27 and 28 do.
 */
async function sourceReference() {
  let unmanagedFixtureDatabase, schemaAt49, applyRegistryMigration, schema26;
  try {
    const source = path => new URL(`../src/server/${path}`, import.meta.url);
    ({ unmanagedFixtureDatabase } = await import(source("unmanaged-sqlite-fixture.ts").href));
    ({ schemaAt49 } = await import(source("infrastructure/sqlite/fixtures/released-schema.ts").href));
    ({ applyRegistryMigration } = await import(source("infrastructure/sqlite/migration-registry.ts").href));
    schema26 = await readFile(source("infrastructure/sqlite/fixtures/schema-v26.sql"), "utf8");
  } catch { throw new Error("archive: schema reference source could not be loaded"); }
  check([unmanagedFixtureDatabase, schemaAt49, applyRegistryMigration].every(each => typeof each === "function"), "schema reference source has no fixture");
  const build = write => {
    let database;
    try { database = unmanagedFixtureDatabase(); write(database); return observe(database); }
    catch { throw new Error("archive: schema reference could not be built"); }
    finally { database?.close(); }
  };
  const reference = {
    [PRE_FENCE_SCHEMA]: build(database => {
      database.exec(schema26);
      database.exec(`CREATE INDEX IF NOT EXISTS knowledge_import_sources_target ON knowledge_import_sources(project_id,target_kind,target_id);
        INSERT INTO schema_migrations(version,applied_at) VALUES(27,'2026-11-01T00:00:00.000Z')`);
      applyRegistryMigration(database);
    }),
    [FENCED_SCHEMA]: build(database => { schemaAt49(database, true); }),
  };
  checkRegistry(reference[PRE_FENCE_SCHEMA].registry, PRE_FENCE_SCHEMA, "schema 28 reference");
  checkRegistry(reference[FENCED_SCHEMA].registry, FENCED_SCHEMA, "schema 49 reference");
  return reference;
}

/** An installation as a release leaves it: owner, one project, an installation token, one orderly start and stop. */
async function install(ctx, pkg, instance) {
  const run = async (step, args, env) => {
    const { status, stdout } = await ctx.run(pkg, instance, args, env);
    check(status === 0, `release ${step} failed`);
    return stdout;
  };
  const { token } = parse(await run("owner bootstrap", ["identity", "bootstrap-owner"]), "release owner bootstrap returned no JSON");
  check(typeof token === "string" && token.length > 0, "release owner bootstrap failed");
  await run("project creation", ["identity", "create-knowledge-project", "--name", "Schema"], { WORKTREE_CONTROL_OWNER_TOKEN: token });
  // A service start refuses to issue the first token itself.
  await run("installation token", ["auth", "token", "generate"]);
  await ctx.serve(pkg, instance, [], async () => {});
}

/**
 * What each release's installed bytes write is the frozen schema 28 or 49, and the installed candidate brings each to
 * the same schema 64 as a fresh installation of its own. Returns counters, timings and pinned versions only.
 */
export async function checkSchemas(ctx) {
  const reference = await sourceReference();

  const first = await ctx.instance("schema-new");
  const { status } = await ctx.run("candidate", first, ["auth", "token", "generate"]);
  check(status === 0, "candidate installation failed");
  const fresh = await ctx.read(first, observe);
  checkRegistry(fresh.registry, CANDIDATE_SCHEMA, "fresh candidate");
  checkIndexes(fresh.catalogue, "fresh candidate");
  checkMarker(fresh.marker, true, "fresh candidate");
  await confirmCurrent(ctx, first, null);
  const transition = ofTransition(reference[FENCED_SCHEMA].catalogue);
  const exactObjects = fresh.catalogue.filter(transition).length;
  check(exactObjects > REBUILT_TABLES.length, "fresh candidate lacks the transition objects");

  const releases = {};
  for (const { pkg, name, schema } of LINEAGES) {
    const instance = await ctx.instance(name);
    await install(ctx, pkg, instance);
    const released = await ctx.read(instance, observe), label = `release ${pkg}`;
    checkRegistry(released.registry, schema, label);
    // The source still holds the released text of 49, so nothing may differ there. The fixture of 28 writes step 27 with
    // other white space than the releases did; the report counts such objects.
    const respaced = compareCatalogues(released.catalogue, reference[schema].catalogue, schema === FENCED_SCHEMA ? everyObject : noObject, label);

    const { establishmentBackup, applyMs } = await upgrade(ctx, instance, schema);
    const upgraded = await ctx.read(instance, observe), after = `upgraded ${pkg}`;
    checkRegistry(upgraded.registry, CANDIDATE_SCHEMA, after);
    checkIndexes(upgraded.catalogue, after);
    checkMarker(upgraded.marker, false, after);
    releases[pkg] = {
      schema, objects: released.catalogue.length, steps: released.registry.length, respaced,
      upgraded: {
        schema: CANDIDATE_SCHEMA, established: establishmentBackup !== null, planSteps: transitionSteps(establishmentBackup === null ? schema : CANDIDATE_SCHEMA).length,
        objects: upgraded.catalogue.length, respaced: compareCatalogues(upgraded.catalogue, fresh.catalogue, schema === FENCED_SCHEMA ? everyObject : transition, after), applyMs,
      },
    };
  }
  return {
    fresh: { schema: CANDIDATE_SCHEMA, objects: fresh.catalogue.length, exactObjects, steps: fresh.registry.length, recordedSteps: RECORDED_STEPS.length, requiredIndexes: REQUIRED_INDEXES.length },
    releases,
  };
}
