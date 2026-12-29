// test-tier: heavy (child processes)
import { execFile } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { promisify } from "node:util";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";

import { openStoreAt49 } from "../../src/server/infrastructure/sqlite/fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "../../src/server/infrastructure/sqlite/migration-registry";
import { upgradePlanPath } from "../../src/server/infrastructure/sqlite/upgrade-plan";
import { AuthenticationService } from "../../src/server/modules/authentication";
import { LegacyKnowledgeContentService } from "../../src/server/modules/knowledge/legacy-content-fixture";
import { ownedFixtureDatabase } from "../../src/server/unmanaged-sqlite-fixture";
import { addRegistration, installationActor } from "../support/stored-state";

const exec = promisify(execFile);
const cli = resolve("dist/cli/index.js");
const PAST = "2025-03-01T10:00:00.000Z";
const HASH = /^[0-9a-f]{64}$/;
const RAW_CONTROL = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\u202e]/;

/** A conforming ID that is all of `ACTIVE` a reader sees when it stops at U+0000. The repair must leave this project alone. */
const TWIN = "legacy";
const ACTIVE = "legacy\u0000ops room\u202e/\u001b[31m";
/** As the released archive import stored one: a leading U+FEFF and a trailing space are part of the ID. */
const ARCHIVED = "\ufeffArchived notes\u001b[31m ";
const REPAIRED = new Map([[ACTIVE, "ops-room"], [ARCHIVED, "archived-notes"]]);
/** Text that only the old IDs contain. */
const OLD_TEXT = ["ops room", "Archived notes"];
/** The path a Hub import recorded for its source; no command may print it. */
const SOURCE_REPOSITORY = "/srv/private-hub-checkout-7f3a";

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

/** Synthetic directories only, with a clean environment: no command can take a path of this host. */
function installation() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project-id-repair-"))); roots.push(root);
  const data = join(root, "data"), state = join(root, "state"), backups = join(root, "maintenance");
  for (const directory of [data, state]) mkdirSync(directory, { mode: 0o700 });
  const env = { NODE_ENV: "test" as const, HOME: root, PATH: process.env.PATH, LANG: "C.UTF-8", SHELL: "/bin/sh",
    XDG_CONFIG_HOME: join(root, "config"), XDG_DATA_HOME: join(root, "xdg-data"), XDG_STATE_HOME: join(root, "xdg-state") };
  return { root, data, state, backups, env, database: join(data, "state.sqlite3"), outputs: [] as string[] };
}
type Installation = ReturnType<typeof installation>;

/** One finite CLI command, whatever its exit code. */
async function run(f: Installation, args: string[]): Promise<{ code: number; stdout: string; stderr: string }> {
  let result: { code: number; stdout: string; stderr: string };
  try { result = { code: 0, ...await exec(process.execPath, [cli, ...args, "--data-dir", f.data, "--state-dir", f.state], { env: f.env, timeout: 20_000 }) }; }
  catch (error) {
    const { code, stdout, stderr } = error as { code?: unknown; stdout: string; stderr: string };
    if (typeof code !== "number") throw error;
    result = { code, stdout, stderr };
  }
  f.outputs.push(result.stdout, result.stderr);
  return result;
}
/** The one JSON document of a command, which must reach a terminal with no active character from a stored ID. */
function parsed<T>(text: string): T {
  expect(RAW_CONTROL.test(text), "The output carries a raw control character.").toBe(false);
  return JSON.parse(text) as T;
}
async function succeed<T>(f: Installation, args: string[]): Promise<T> {
  const result = await run(f, args);
  expect(result.code, `${args.slice(0, 2).join(" ")}: ${result.stderr}`).toBe(0);
  return parsed<T>(result.stdout);
}
function input(f: Installation, name: string, value: unknown): string {
  const file = join(f.root, name);
  writeFileSync(file, JSON.stringify(value), { mode: 0o600 });
  return file;
}
const mappingFile = (f: Installation, name: string, projects: Iterable<readonly [string, string]>) =>
  input(f, name, { format: 1, projects: [...projects].map(([from, to]) => ({ from, to })) });

/**
 * A published Hub import exactly as the released importer stored one, with every ID derived from the project ID of
 * that time. The rows are written directly because the current importer refuses such a target; the store's own guarded
 * handle keeps the fence's witness confirmed over them.
 */
function importedAt49(store: ReturnType<typeof openStoreAt49>, projectId: string, projectName: string, sourceId: string, paths: readonly string[]): void {
  const database = ownedFixtureDatabase(store), commit = "c".repeat(40), planHash = sha(`plan of ${sourceId}`), planId = `hub:${sourceId}:${commit}:${planHash.slice(0, 16)}`;
  const batch = `hub-import:${sha(`${planId}\0${projectId}`).slice(0, 24)}`, derived = (path: string, kind: string) => sha([projectId, sourceId, path, kind].join("\0")).slice(0, 32);
  database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,
      expected_target_revision,actor_principal_id,authentication_method,status,cursor,total_items,created_at,updated_at,published_at)
    VALUES(?,?,?,?,?,?,?,?,NULL,'installation','installation_token','published',?,?,?,?,?)`)
    .run(batch, planId, planHash, sourceId, SOURCE_REPOSITORY, commit, projectId, projectName, paths.length, paths.length, PAST, PAST, PAST);
  database.prepare("INSERT INTO knowledge_project_grants(principal_id,project_id,permissions_json,revoked_at) VALUES('installation',?,?,NULL)")
    .run(projectId, JSON.stringify(["knowledge:read", "knowledge:write"]));
  for (const path of paths) {
    database.prepare(`INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at)
      VALUES(?,?,'Imported task','Imported body','open','later',1,'installation',?,?)`).run(derived(path, "task"), projectId, PAST, PAST);
    database.prepare(`INSERT INTO knowledge_import_sources(id,project_id,batch_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,
        mapping_version,target_kind,target_id,original_payload_json,created_at,target_revision) VALUES(?,?,?,?,?,?,?,'A',?,2,'task',?,?,?,1)`)
      .run(derived(path, "source"), projectId, batch, sourceId, SOURCE_REPOSITORY, commit, path, sha(path), derived(path, "task"), JSON.stringify({ id: "A", title: "Imported task" }), PAST);
  }
}

/** A used schema-49 installation. Returns the registration linked to the active project. */
function seed(f: Installation): string {
  const store = openStoreAt49(f.database);
  try {
    // An active installation token, so that `upgrade inspect` asks for no authentication decision.
    new AuthenticationService(store, undefined, undefined, undefined, undefined, "offline").generateToken("integration-fixture");
    const actor = installationActor(store), knowledge = new LegacyKnowledgeContentService(store, () => PAST), key = () => ({ idempotencyKey: randomUUID() });
    for (const [id, name] of [[TWIN, "Prefix twin"], [ACTIVE, "Operations"], [ARCHIVED, "Archive"]] as const) {
      store.saveKnowledgeProject({ id, name, status: "active", revision: 1, createdAt: PAST, updatedAt: PAST }, "fixture");
      knowledge.createTask(id, { title: `Task of ${name}`, description: "Fixture body" }, key(), actor);
    }
    importedAt49(store, ACTIVE, "Operations", "hub", ["docs/backlog/feature/A.json"]);
    // An import that left no record: only its batch still names the source.
    importedAt49(store, ARCHIVED, "Archive", "empty-hub", []);
    const registration = addRegistration(store, { name: "Linked repository", repositoryPath: join(f.root, "repository"), port: 5231, executable: "node", args: [] }).id;
    knowledge.setRuntimeLink(ACTIVE, registration, store.getKnowledgeProject(ACTIVE)!.revision, key(), actor);
    knowledge.archiveProject(ARCHIVED, store.getKnowledgeProject(ARCHIVED)!.revision, key(), actor);
    return registration;
  } finally { store.close(); }
}

/** Every file a refused, read-only or repeated command leaves alone. Locks and SQLite's shared memory are transient; an empty WAL is no WAL. */
function observed(f: Installation): Record<string, string> {
  return Object.fromEntries([f.data, f.state, f.backups].filter(directory => existsSync(directory)).flatMap(directory =>
    readdirSync(directory, { recursive: true, encoding: "utf8" }).map(name => join(directory, name)).filter(file => {
      const stat = lstatSync(file);
      return stat.isFile() && !/(\.lock|-shm)$/.test(file) && !(file.endsWith("-wal") && stat.size === 0);
    }).sort().map(file => [file, sha(readFileSync(file))])));
}

/** The tables of the fixture that name a Knowledge project, with the column that does. */
const NAMED_BY = {
  knowledge_projects: "id", knowledge_project_grants: "project_id", knowledge_project_runtime_links: "knowledge_project_id", knowledge_tasks: "project_id",
  knowledge_history: "project_id", knowledge_idempotency: "project_id", knowledge_import_batches: "target_project_id", knowledge_import_sources: "project_id",
} as const;
type Table = keyof typeof NAMED_BY;
type Rows = Record<Table, Record<string, unknown>[]>;
const TABLES = Object.keys(NAMED_BY) as Table[];
function read<T>(file: string, operation: (database: Database.Database) => T): T {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try { return operation(database); } finally { database.close(); }
}
const stored = (file: string): Rows => read(file, database =>
  Object.fromEntries(TABLES.map(table => [table, database.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])) as Rows);

/** The rows a repair must leave: only project IDs change, in their columns and in a project's own history. Derived IDs, revisions and stored results stay. */
function repaired(rows: Rows): Rows {
  const moved = (id: unknown) => REPAIRED.get(id as string) ?? id;
  return Object.fromEntries(TABLES.map(table => [table, rows[table].map(row => {
    const next: Record<string, unknown> = { ...row, [NAMED_BY[table]]: moved(row[NAMED_BY[table]]) };
    if (table === "knowledge_history" && row.record_kind === "project") {
      next.record_id = moved(row.record_id);
      if (typeof row.previous_json === "string") {
        const previous = JSON.parse(row.previous_json) as Record<string, unknown>;
        next.previous_json = JSON.stringify("id" in previous ? { ...previous, id: moved(previous.id) } : previous);
      }
    }
    return next;
  })])) as Rows;
}

interface Inspection { planHash: string; review: unknown }
interface Imports { preflight: string; offset: number; nextOffset: number | null; imports: { recordedTargetProjectId: string; targetProjectId: string; actorPrincipalId: string }[] }
async function imports(f: Installation): Promise<Imports["imports"]> {
  const page = await succeed<Imports>(f, ["project-ids", "imports"]);
  expect(page).toMatchObject({ preflight: expect.stringMatching(HASH), offset: 0, nextOffset: null });
  return [...page.imports].sort((a, b) => Buffer.compare(Buffer.from(a.targetProjectId), Buffer.from(b.targetProjectId)));
}

describe("the offline repair of Knowledge project IDs on a schema-49 installation", () => {
  it("replaces every invalid ID once, keeps the old ones in its backup and hands over to the ordinary upgrade", async () => {
    const f = installation(), registration = seed(f), before = stored(f.database);
    // The comparison below rests on every table naming an old ID.
    for (const table of TABLES) expect(repaired(before)[table], table).not.toEqual(before[table]);
    const recorded = await imports(f);
    expect(recorded).toEqual([ACTIVE, ARCHIVED].map(id => expect.objectContaining({ targetProjectId: id, actorPrincipalId: "installation" })));

    const untouched = observed(f);
    expect(existsSync(f.backups)).toBe(false);
    // One archived project left out, then a new ID that another project has: no plan, no backup, no write.
    const refusals: [string, [string, string][]][] = [
      ["partial.json", [[ACTIVE, "ops-room"]]],
      ["taken.json", [[ACTIVE, "ops-room"], [ARCHIVED, TWIN]]],
    ];
    for (const [name, projects] of refusals) {
      const refused = await run(f, ["project-ids", "inspect", "--mapping", mappingFile(f, name, projects)]);
      expect(refused.code, name).not.toBe(0); expect(refused.stdout, name).toBe("");
      expect(parsed(refused.stderr), name).toMatchObject({ code: expect.any(String) });
      expect(observed(f), name).toEqual(untouched);
    }

    const inspection = await succeed<Inspection>(f, ["project-ids", "inspect", "--mapping", mappingFile(f, "mapping.json", REPAIRED)]);
    expect(inspection).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, planHash: expect.stringMatching(HASH), nextStep: "project-ids apply" });
    // One completed import for each of the two mappings.
    expect(JSON.stringify(inspection.review).match(/"completedImports":\d+/g)).toEqual(['"completedImports":1', '"completedImports":1']);
    const planned = observed(f), planFiles = Object.keys(planned).filter(file => !(file in untouched));
    expect(planned).toMatchObject(untouched); expect(planFiles).not.toEqual([]);

    const apply = ["project-ids", "apply", "--expect", inspection.planHash, "--backup-dir", f.backups];
    const applied = await succeed<{ backup: string }>(f, apply);
    expect(applied).toMatchObject({ schemaVersion: 49, planHash: inspection.planHash, alreadyApplied: false, backup: expect.any(String), planRemoved: true, nextStep: "upgrade inspect" });
    expect(dirname(applied.backup)).toBe(f.backups);
    expect(basename(applied.backup)).toMatch(/^pre-project-id-repair-v49-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/);
    expect(readdirSync(f.backups)).toEqual([basename(applied.backup)]);
    expect(planFiles.filter(file => existsSync(file))).toEqual([]);
    // Every reference followed its project, and nothing else changed; the backup still holds the old IDs with their links.
    expect(stored(f.database)).toEqual(repaired(before));
    expect(stored(join(applied.backup, "state.sqlite3"))).toEqual(before);
    expect(read(f.database, database => database.pragma("foreign_key_check"))).toEqual([]);

    // The same command again, as after a lost output: the plan is gone, and the answer rests on the stored evidence.
    const settled = observed(f);
    expect(await succeed(f, apply)).toMatchObject({ schemaVersion: 49, planHash: inspection.planHash, alreadyApplied: true, backup: null, planRemoved: true, nextStep: "upgrade inspect" });
    // The recorded results keep their author and the target of their time.
    const results = await imports(f);
    expect(results).toEqual([ARCHIVED, ACTIVE].map(id =>
      expect.objectContaining({ recordedTargetProjectId: id, targetProjectId: REPAIRED.get(id), actorPrincipalId: "installation" })));
    expect(observed(f)).toEqual(settled);

    // The ordinary upgrade takes the new ID as the operator's decision, and its plan names no old one.
    const decisions = input(f, "decisions.json", { links: [{ registrationId: registration, projectId: REPAIRED.get(ACTIVE) }] });
    const upgrade = await succeed<{ planHash: string }>(f, ["upgrade", "inspect", "--decisions", decisions]);
    expect(upgrade).toMatchObject({ state: "upgrade_needed", schemaVersion: 49, planHash: expect.stringMatching(HASH), projectIds: { count: 0 } });
    const upgradePlan = readFileSync(upgradePlanPath(f.database), "utf8");
    for (const text of OLD_TEXT) expect(upgradePlan.includes(text), text).toBe(false);
    expect(await succeed(f, ["upgrade", "apply", "--expect", upgrade.planHash, "--backup-dir", f.backups]))
      .toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: SUPPORTED_SCHEMA_VERSION });
    const upgraded = stored(f.database);
    for (const table of ["knowledge_projects", "knowledge_tasks", "knowledge_import_batches", "knowledge_import_sources"] as const) {
      expect(upgraded[table], table).toMatchObject(repaired(before)[table]);
    }
    expect(read(f.database, database => ({
      parent: database.prepare("SELECT parent_project_id FROM projects WHERE id=?").pluck().get(registration),
      origins: database.prepare("SELECT project_id,source_id,derivation_project_id FROM knowledge_import_origins ORDER BY project_id").raw().all(),
    }))).toEqual({ parent: "ops-room", origins: [["archived-notes", "empty-hub", ARCHIVED], ["ops-room", "hub", ACTIVE]] });

    // The evidence outlives the upgrade: the repair is still recognised and the recorded results read the same.
    const current = observed(f);
    expect(await succeed(f, apply)).toMatchObject({ planHash: inspection.planHash, alreadyApplied: true, backup: null });
    expect(await imports(f)).toEqual(results);
    expect(observed(f)).toEqual(current);
    expect(f.outputs.some(output => output.includes(SOURCE_REPOSITORY)), "An output carries the source repository of an import.").toBe(false);
  }, 120_000);
});
