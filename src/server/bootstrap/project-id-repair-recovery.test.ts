// test-tier: heavy (repair, restore and upgrade cycles)
import { createHash, randomUUID } from "node:crypto";
import * as fs from "node:fs";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerBackup, restoreControllerBackup } from "../controller-backup";
import { recordHash, SqliteStateStore, SUPPORTED_SCHEMA_VERSION, UpgradeError } from "../infrastructure/sqlite";
import { BACKUP_LIMITS, parseManifest, readBoundedJson, validateBackup } from "../infrastructure/sqlite/backup-validation";
import { exact } from "../infrastructure/sqlite/fixtures/exact-rows";
import { createFencedAt49 } from "../infrastructure/sqlite/fixtures/released-schema";
import { rehearsalRoot } from "../infrastructure/sqlite/maintenance-scratch";
import { PROJECT_ID_REPAIR_EVENTS, PROJECT_ID_REPAIR_SETTING, readRepairEvidence } from "../infrastructure/sqlite/project-id-repair-evidence";
import { projectIdRepairPlanPath } from "../infrastructure/sqlite/project-id-repair-plan";
import { SecurityFence, securityFenceRoot } from "../infrastructure/sqlite/security-fence";
import { upgradePlanPath } from "../infrastructure/sqlite/upgrade-plan";
import { resolveAppPaths, type AppPaths } from "../paths";
import { unmanagedFixtureDatabase } from "../unmanaged-sqlite-fixture";
import { maintainSecurityFence } from "./security-maintenance";
import { applyProjectIdRepair, applyUpgrade, inspectProjectIdImports, inspectProjectIdRepair, inspectUpgrade } from "./upgrade-maintenance";

// The witness faults fail one rename or directory sync of the fence's own files.
vi.mock("node:fs", async original => ({ ...await original<typeof import("node:fs")>() }));

/**
 * The offline project ID repair through its bootstrap composition when a run
 * fails, its output is lost, its evidence is damaged or a backup is restored:
 * what each command then answers, what it leaves alone, and that the
 * operator's next steps end in an upgraded database with the import origins of
 * the repair that counted. Both accepted shapes: the released schema 49, and
 * the supported schema with a pending upgrade marker.
 *
 * The run that simply succeeds is covered through the compiled CLI by
 * `tests/integration/project-id-repair.test.ts`, the coordinator's single
 * refusals by `project-id-repair-maintenance.test.ts` beside it. The faults
 * here hit the real transaction and the real witness file.
 * Synthetic data in temporary directories only.
 */
const SHAPES = [49, SUPPORTED_SCHEMA_VERSION] as const;
const CYCLE = 120_000;
const AT = "2026-12-29T20:00:00.000Z", LATER = "2026-12-29T21:00:00.000Z";
const HASH = /^[0-9a-f]{64}$/;

interface Mapping { from: string; to: string }
/** In byte order. A conforming ID, `legacy`, is all of the first one that a reader sees when it stops at U+0000. */
const ACTIVE = "legacy\u0000ops room", ARCHIVED = "\ufeffold notes ";
const MAPPING: readonly Mapping[] = [{ from: ACTIVE, to: "ops-room" }, { from: ARCHIVED, to: "old-notes" }];
const OTHER_MAPPING: readonly Mapping[] = [{ from: ACTIVE, to: "operations" }, { from: ARCHIVED, to: "archive" }];
const PROJECT_IDS = [ACTIVE, ARCHIVED, "legacy"];
/** Text that only the old IDs contain: no refusal and no upgrade plan may carry it. */
const OLD_TEXT = ["ops room", "old notes"];
const RAW_SOURCE = " raw\u0000source ";
/** The import origins the upgrade writes after a repair with this mapping, one for each source of a repaired project. */
const originsOf = ([active, archived]: readonly Mapping[]) => [[active.to, "broken-hub", ACTIVE], [active.to, "hub", ACTIVE], [archived.to, RAW_SOURCE, ARCHIVED]]
  .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));

const roots: string[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

interface Installation { root: string; paths: AppPaths; backups: string }
const canonical = ({ paths }: Installation) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (f: Installation) => join(securityFenceRoot(canonical(f)), "witness.json");
const planFile = (f: Installation) => projectIdRepairPlanPath(canonical(f));
const witness = (f: Installation) => JSON.parse(readFileSync(witnessFile(f), "utf8")).payload as { format: number; state: string; upgrade?: { plan: string } };
function read<T>(file: string, operation: (database: Database.Database) => T): T {
  const database = new Database(file, { readonly: true, fileMustExist: true });
  try { return operation(database); } finally { database.close(); }
}
const live = <T,>(f: Installation, operation: (database: Database.Database) => T): T => read(f.paths.databasePath, operation);
/** Changes the file outside its owner, then confirms the fence over the result, as an earlier offline run would have left it. */
function edit(f: Installation, change: (database: Database.Database) => unknown): void {
  const database = unmanagedFixtureDatabase(f.paths.databasePath);
  try { change(database); SecurityFence.attach(canonical(f), database, true); } finally { database.close(); }
}

/** The projects and their imports, with columns every schema from 40 on has. */
function seed(database: Database.Database): void {
  const project = database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'Fixture',?,1,?,?)");
  project.run(ACTIVE, "active", AT, AT); project.run(ARCHIVED, "archived", AT, AT); project.run("legacy", "active", AT, AT);
  const batch = database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,actor_principal_id,
    authentication_method,status,cursor,total_items,created_at,updated_at,published_at,error) VALUES(?,?,?,?,'/synthetic/hub',?,?,'Fixture','installation','none',?,0,0,?,?,?,?)`);
  const batches: [string, string, string, "published" | "failed", string][] = [
    ["first", "hub", ACTIVE, "published", AT], ["second", "hub", ACTIVE, "published", LATER], ["broken", "broken-hub", ACTIVE, "failed", AT],
    ["raw", RAW_SOURCE, ARCHIVED, "published", AT], ["unrelated", "hub", "legacy", "published", AT],
  ];
  for (const [index, [id, source, target, status, at]] of batches.entries()) {
    const commit = String(index + 1).padStart(40, "0"), hash = "b".repeat(64);
    batch.run(id, `hub:${source}:${commit}:${hash.slice(0, 16)}`, hash, source, commit, target, status, at, at, status === "published" ? at : null, status === "failed" ? "synthetic failure" : null);
  }
  database.prepare(`INSERT INTO knowledge_import_sources(id,project_id,batch_id,source_id,source_repository,source_commit,source_path,source_sha256,mapping_version,created_at)
    VALUES('row',?,'second','hub','/synthetic/hub',?,'A.json',?,2,?)`).run(ACTIVE, "2".padStart(40, "0"), "d".repeat(64), LATER);
}

function directories(): Installation {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project-id-recovery-"))); roots.push(root);
  return { root, paths: resolveAppPaths(join(root, "data"), join(root, "state")), backups: join(root, "maintenance") };
}
/** `auth fence resume`: the quarantine, which also brings a schema-49 database to the supported one with a pending marker. */
function resume(f: Installation): void {
  const { preflight, trusted } = maintainSecurityFence(f.paths, { action: "inspect" });
  expect(trusted).toBe(false);
  expect(maintainSecurityFence(f.paths, { action: "resume", expect: preflight, mode: "token" })).toMatchObject({ trusted: true, quarantined: true, schemaVersion: SUPPORTED_SCHEMA_VERSION });
}
/** A stopped, fenced installation of the shape with the seeded projects. */
function installation(shape: number): Installation {
  const f = directories();
  createFencedAt49(f.paths.databasePath);
  edit(f, seed);
  if (shape > 49) { rmSync(witnessFile(f)); resume(f); }
  return f;
}

const options = (directory: string) => ({ directory, applicationVersion: "0.0.0-fixture" });
const propose = async (f: Installation, projects: readonly Mapping[] = MAPPING) => {
  const mappingFile = join(f.root, "mapping.json");
  writeFileSync(mappingFile, JSON.stringify({ format: 1, projects }), { mode: 0o600 });
  return inspectProjectIdRepair(f.paths, { mappingFile });
};
const repair = async (f: Installation, expect: string, directory = f.backups) => applyProjectIdRepair(f.paths, { expect }, options(directory));
const imports = async (f: Installation) => (await inspectProjectIdImports(f.paths, {})).imports;
const backups = (f: Installation) => existsSync(f.backups) ? readdirSync(f.backups).sort() : [];
const evidence = (f: Installation) => live(f, readRepairEvidence);
/** The recorded origins. Only the supported schema has their table. */
const origins = (f: Installation) => live(f, database => database.prepare("SELECT project_id,source_id,derivation_project_id FROM knowledge_import_origins ORDER BY project_id,source_id").raw().all());
const projectIds = (database: Database.Database) => (database.prepare("SELECT id FROM knowledge_projects").pluck().all() as string[]).sort();
const repairedIds = (projects: readonly Mapping[]) => ["legacy", ...projects.map(({ to }) => to)].sort();

const sha = (file: string) => createHash("sha256").update(readFileSync(file)).digest("hex");
/** Every file of the installation but its backups. Locks and SQLite's shared memory are transient, and an empty WAL is no WAL. */
const observed = (f: Installation): Record<string, string> => Object.fromEntries([f.paths.dataDirectory, f.paths.stateDirectory].filter(directory => existsSync(directory))
  .flatMap(directory => readdirSync(directory, { recursive: true, encoding: "utf8" }).map(name => join(directory, name)))
  .filter(file => { const stat = lstatSync(file); return stat.isFile() && !/(\.lock|-shm)$/.test(file) && !(file.endsWith("-wal") && stat.size === 0); }).sort().map(file => [file, sha(file)]));

/** The refusal of one command, which carries no old ID and no path. */
async function refusal(f: Installation, operation: () => unknown): Promise<UpgradeError> {
  let result: unknown;
  try { result = await operation(); } catch (error) {
    expect(error).toBeInstanceOf(UpgradeError);
    const refused = error as UpgradeError, text = `${refused.message} ${JSON.stringify(refused)}`;
    for (const secret of [...OLD_TEXT, f.root]) expect(text).not.toContain(secret);
    return refused;
  }
  throw new Error(`Expected a refusal, got ${JSON.stringify(result)}.`);
}
const findings = (error: UpgradeError) => error.details?.findings.map(({ id }) => id);
/** A refusal that leaves every file as it was and takes no backup. */
async function refusedUnchanged(f: Installation, operation: () => unknown): Promise<UpgradeError> {
  const before = [observed(f), backups(f)], error = await refusal(f, operation);
  expect([observed(f), backups(f)]).toEqual(before);
  return error;
}
/** While the fence is not trusted, no command reads the database's answer or writes anything. */
async function expectFenced(f: Installation, planHash: string): Promise<void> {
  for (const command of [() => repair(f, planHash), () => imports(f), () => propose(f)]) {
    expect(await refusedUnchanged(f, command)).toMatchObject({ code: "upgrade_wrong_state", nextStep: "auth fence resume", state: "fenced", committed: false });
  }
  const before = observed(f);
  expect(inspectUpgrade(f.paths)).toMatchObject({ state: "fenced", nextStep: "auth fence resume" });
  expect(observed(f)).toEqual(before);
}
/** The same command again: it confirms the stored repair and changes nothing. The directory it names is not even created. */
async function expectReplay(f: Installation, planHash: string, planRemoved: boolean): Promise<void> {
  const before = observed(f), directory = join(f.root, `unused-${randomUUID()}`), complete = live(f, markerState) === "complete";
  expect(await repair(f, planHash, directory)).toEqual({ state: complete ? "current" : "upgrade_needed", schemaVersion: live(f, schemaVersion), planHash, alreadyApplied: true, backup: null, planRemoved,
    nextStep: complete ? "none" : "upgrade inspect" });
  expect(existsSync(directory)).toBe(false);
  expect(observed(f)).toEqual(before);
}
const schemaVersion = (database: Database.Database) => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get() as number;
const markerState = (database: Database.Database) => database.prepare("SELECT 1 FROM sqlite_master WHERE name='upgrade_marker'").get()
  ? database.prepare("SELECT state FROM upgrade_marker WHERE singleton=1").pluck().get() : "absent";

/** The kept backup is a valid private tree at the schema and still has the old IDs and no evidence. */
function expectRepairBackup(f: Installation, name: string, shape: number): void {
  const root = join(f.backups, name), manifest = parseManifest(readBoundedJson(join(root, "manifest.json"), BACKUP_LIMITS.manifestBytes, true));
  expect(name).toMatch(new RegExp(`^pre-project-id-repair-v${shape}-[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$`));
  validateBackup(root, manifest, true);
  expect(manifest).toMatchObject({ applicationVersion: "0.0.0-fixture", database: { schemaVersion: shape } });
  expect(read(join(root, "state.sqlite3"), database => [projectIds(database), readRepairEvidence(database)])).toEqual([[...PROJECT_IDS].sort(), { state: "absent" }]);
}
async function repaired(f: Installation, projects: readonly Mapping[] = MAPPING) {
  const { planHash, schemaVersion: schema } = await propose(f, projects), result = await repair(f, planHash);
  expect(result).toMatchObject({ state: "upgrade_needed", schemaVersion: schema, planHash, alreadyApplied: false, planRemoved: true, nextStep: "upgrade inspect" });
  expect(witness(f)).toMatchObject({ format: 2, state: "confirmed", upgrade: { plan: planHash } });
  expect(live(f, projectIds)).toEqual(repairedIds(projects));
  expect(evidence(f)).toMatchObject({ state: "verified", missingOrigins: 3, receipt: { plan: planHash, schema, mappings: 2, sources: 3, results: 3 } });
  return { planHash, backup: result.backup! };
}
/** The ordinary upgrade that follows. Its plan names no old ID, and it writes the origins of `projects`. */
async function upgraded(f: Installation, projects: readonly Mapping[] = MAPPING): Promise<string> {
  const inspection = inspectUpgrade(f.paths);
  expect(inspection).toMatchObject({ state: "upgrade_needed", planHash: expect.stringMatching(HASH), projectIds: { count: 0 }, review: { importOrigins: { repair: "verified", mappings: 2, sources: 3 } } });
  const plan = readFileSync(upgradePlanPath(canonical(f)), "utf8");
  for (const text of OLD_TEXT) expect(plan).not.toContain(text);
  const result = await applyUpgrade(f.paths, { expect: inspection.planHash! }, options(f.backups));
  expect(result).toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: SUPPORTED_SCHEMA_VERSION });
  expect(origins(f)).toEqual(originsOf(projects));
  expect(evidence(f)).toMatchObject({ state: "verified", missingOrigins: 0 });
  return result.backup!;
}

/** The repair's transaction runs on the private copy first, then on the installation's own file, told apart by that file. */
type Connection = "rehearsal" | "source";
function connections(f: Installation): (database: Database.Database) => Connection {
  const source = statSync(f.paths.databasePath);
  return database => { const file = statSync(database.name, { throwIfNoEntry: false }); return file?.dev === source.dev && file.ino === source.ino ? "source" : "rehearsal"; };
}
/** Runs `act` at the last write of the repair's transaction, the receipt, when every ID is rewritten. An `act` that throws rolls it back. */
function atReceipt(f: Installation, act: (connection: Connection) => void): Connection[] {
  const hits: Connection[] = [], of = connections(f), prepare = Database.prototype.prepare;
  vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
    if (sql.startsWith("INSERT INTO controller_settings") && this.inTransaction
      && prepare.call(this, "SELECT 1 FROM controller_audit_events WHERE event_type=?").get(PROJECT_ID_REPAIR_EVENTS.applied)) {
      const connection = of(this); hits.push(connection);
      expect(prepare.call(this, "SELECT count(*) FROM knowledge_projects WHERE id IN (?,?)").pluck().get(...MAPPING.map(({ from }) => from))).toBe(0);
      act(connection);
    }
    return prepare.call(this, sql);
  } as typeof prepare);
  return hits;
}
/** Fails the first statement after the COMMIT on the installation's own file, where `initializeSchema` turns the foreign keys on again. */
function afterCommit(f: Installation): () => boolean {
  let injected = false;
  const of = connections(f), pragma = Database.prototype.pragma;
  vi.spyOn(Database.prototype, "pragma").mockImplementation(function (this: Database.Database, source, settings) {
    const result = pragma.call(this, source, settings);
    if (!injected && source === "foreign_keys = ON" && !this.readonly && !this.inTransaction && of(this) === "source"
      && this.prepare("SELECT 1 FROM controller_settings WHERE key=?").get(PROJECT_ID_REPAIR_SETTING)) { injected = true; throw new Error("fixture fault after the commit"); }
    return result;
  });
  return () => injected;
}
/**
 * Fails the publication of this run's witness in `state`: at its rename, so the
 * earlier one stays, or at the directory sync after it, so the new one is there
 * but not durable.
 */
function atWitness(f: Installation, state: "pending" | "confirmed", stage: "rename" | "sync"): () => boolean {
  let injected = false, published = false;
  const file = witnessFile(f), directory = lstatSync(securityFenceRoot(canonical(f))), rename = fs.renameSync, sync = fs.fsyncSync;
  const fault = () => { injected = true; return Object.assign(new Error("fixture witness fault"), { code: "EIO" }); };
  vi.spyOn(fs, "renameSync").mockImplementation((from, to) => {
    if (String(to) !== file) { rename(from, to); return; }
    const { payload } = JSON.parse(readFileSync(String(from), "utf8")) as { payload: { format: number; state: string } };
    const target = payload.format === 2 && payload.state === state;
    if (!injected && target && stage === "rename") throw fault();
    rename(from, to);
    published = target;
  });
  vi.spyOn(fs, "fsyncSync").mockImplementation(fd => {
    if (stage === "sync" && !injected && published) { const open = fs.fstatSync(fd); if (open.dev === directory.dev && open.ino === directory.ino) throw fault(); }
    sync(fd);
  });
  return () => injected;
}

const ledgerFile = (f: Installation) => join(`${canonical(f)}.backup-operations`, "user-schedules.json");
/** The export schedule file with one schedule for `projectId`, as a start of the controller leaves it beside the database. */
function writeSchedule(f: Installation, projectId: string): void {
  const payload = { format: 3, executions: [], schedules: [{ projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30,
    id: randomUUID(), version: 1, restoreGeneration: "", owner: { kind: "installation" }, nextAt: null, suspended: null, reason: null, retention: "idle" }] };
  mkdirSync(`${canonical(f)}.backup-operations`, { recursive: true, mode: 0o700 });
  writeFileSync(ledgerFile(f), JSON.stringify({ payload, sha256: recordHash(payload) }), { mode: 0o600 });
}

/** The database and the witness as they are now; the returned function puts exactly these bytes back into the same files. */
function saved(f: Installation): () => void {
  const files = [f.paths.databasePath, witnessFile(f)].map(file => [file, readFileSync(file)] as const);
  return () => {
    for (const suffix of ["-wal", "-shm"]) rmSync(`${f.paths.databasePath}${suffix}`, { force: true });
    for (const [file, bytes] of files) writeFileSync(file, bytes);
  };
}
function restore(f: Installation, backup: string): void {
  restoreControllerBackup(backup, f.paths.databasePath, f.paths.knowledgeAttachmentDirectory);
}

describe.each(SHAPES)("a project ID repair that stops, from schema %i", shape => {
  it("before the witness is pending: every refusal leaves the installation as it was, and the approved plan still applies", async () => {
    const f = installation(shape), { planHash } = await propose(f), begin = vi.spyOn(SecurityFence, "beginUpgrade");
    // A schedule that came after the approval: on an old ID the review is another one, on a new ID the mapping cannot be used.
    writeSchedule(f, ACTIVE);
    expect(await refusedUnchanged(f, () => repair(f, planHash))).toMatchObject({ code: "project_ids_plan_changed", nextStep: "project-ids inspect", committed: false });
    writeSchedule(f, "ops-room");
    expect(await refusedUnchanged(f, () => repair(f, planHash))).toMatchObject({ code: "project_ids_schedule_refused", nextStep: "project-ids inspect", committed: false });
    rmSync(ledgerFile(f));
    const planned = observed(f);
    expect(backups(f)).toEqual([]);

    // The transaction fails on the private copy: the backup is kept and named, the copy is gone.
    const failed = atReceipt(f, () => { throw new Error("fixture rehearsal fault"); }), stopped = await refusal(f, () => repair(f, planHash));
    expect(failed).toEqual(["rehearsal"]);
    expect(stopped).toMatchObject({ code: "project_ids_rehearsal_failed", nextStep: "project-ids inspect", committed: false, state: "upgrade_needed" });
    const [first] = backups(f);
    expect(backups(f)).toEqual([first]);
    expect(findings(stopped)).toEqual(["transaction", first]);
    expectRepairBackup(f, first, shape);
    expect(existsSync(rehearsalRoot(canonical(f)))).toBe(false);
    expect(observed(f)).toEqual(planned);

    // A schedule that comes while the copy is rehearsed, after the first check, is found by the second one.
    vi.mocked(Database.prototype.prepare).mockRestore();
    const passed = atReceipt(f, () => { writeSchedule(f, ARCHIVED); });
    expect(await refusal(f, () => repair(f, planHash))).toMatchObject({ code: "project_ids_plan_changed", committed: false });
    expect(passed).toEqual(["rehearsal"]);
    rmSync(ledgerFile(f));
    expect(observed(f)).toEqual(planned);
    expect(backups(f)).toHaveLength(2);
    expect(begin).not.toHaveBeenCalled();
    vi.restoreAllMocks();

    expect(await repair(f, planHash)).toMatchObject({ alreadyApplied: false, planHash });
    expect(evidence(f)).toMatchObject({ state: "verified", receipt: { plan: planHash } });
    expect(backups(f)).toHaveLength(3);
  }, CYCLE);

  it("before COMMIT: everything is rolled back, and after the resume another mapping is repaired and upgraded", async () => {
    const f = installation(shape), { planHash } = await propose(f), before = live(f, exact), plan = sha(planFile(f));
    const hits = atReceipt(f, connection => { if (connection === "source") throw new Error("fixture fault before the commit"); });
    const error = await refusal(f, () => repair(f, planHash));
    vi.restoreAllMocks();
    expect(hits).toEqual(["rehearsal", "source"]);
    expect(error).toMatchObject({ code: "project_ids_outcome_uncertain", nextStep: "auth fence resume", committed: false, state: "fenced" });
    expect(error.details?.findings).toEqual([expect.objectContaining({ id: "transaction", problem: "the repair did not commit" }), expect.objectContaining({ id: "witness", problem: "the security witness may be pending" })]);
    expect(live(f, exact)).toEqual(before);
    expect(witness(f)).toMatchObject({ format: 2, state: "pending", upgrade: { plan: planHash } });
    expect(sha(planFile(f))).toBe(plan);
    const [kept] = backups(f);
    expect(backups(f)).toEqual([kept]);
    expectRepairBackup(f, kept, shape);
    await expectFenced(f, planHash);

    resume(f);
    expect(evidence(f)).toEqual({ state: "absent" });
    expect(origins(f)).toEqual([]);
    expect(live(f, projectIds)).toEqual([...PROJECT_IDS].sort());
    // The approval was for the bytes from before the quarantine.
    expect(await refusedUnchanged(f, () => repair(f, planHash))).toMatchObject({ code: "upgrade_base_changed", nextStep: "project-ids inspect", committed: false });
    const second = await repaired(f, OTHER_MAPPING);
    expect(second.planHash).not.toBe(planHash);
    expectRepairBackup(f, basename(second.backup), SUPPORTED_SCHEMA_VERSION);
    expect(origins(f)).toEqual([]);
    await upgraded(f, OTHER_MAPPING);
    expect(await refusedUnchanged(f, () => repair(f, planHash))).toMatchObject({ code: "project_ids_evidence_refused", nextStep: "none", committed: false, details: { findings: [{ id: "repaired" }] } });
    await expectReplay(f, second.planHash, true);
  }, CYCLE);

  it.each([
    ["after COMMIT", (f: Installation) => afterCommit(f)],
    ["when the confirmed witness is not durable", (f: Installation) => atWitness(f, "confirmed", "sync")],
  ] as const)("%s: it reports the commit, the same command confirms it without a write, and the upgrade records the origins", async (_name, inject) => {
    const f = installation(shape), { planHash } = await propose(f), listed = await imports(f), plan = sha(planFile(f)), injected = inject(f);
    const error = await refusal(f, () => repair(f, planHash));
    vi.restoreAllMocks();
    expect(injected()).toBe(true);
    expect(error).toMatchObject({ code: "project_ids_outcome_uncertain", committed: true, nextStep: "auth fence resume", state: "fenced" });
    expect(witness(f)).toMatchObject({ format: 2, state: "pending", upgrade: { plan: planHash } });
    expect(live(f, schemaVersion)).toBe(shape);
    expect(live(f, projectIds)).toEqual(repairedIds(MAPPING));
    const stored = evidence(f);
    expect(stored).toMatchObject({ state: "verified", missingOrigins: 3, receipt: { plan: planHash, schema: shape } });
    await expectFenced(f, planHash);
    resume(f);

    // The quarantine keeps the evidence and writes no origin. The executed plan was never removed, and a confirmation leaves it.
    expect(evidence(f)).toEqual(stored);
    expect(origins(f)).toEqual([]);
    await expectReplay(f, planHash, false);
    expect(sha(planFile(f))).toBe(plan);
    expect(backups(f)).toHaveLength(1);
    const results = await imports(f);
    expect(results).toEqual(listed.map(entry => ({ ...entry, targetProjectId: MAPPING.find(({ from }) => from === entry.recordedTargetProjectId)!.to })));
    expect(results.map(({ id }) => id)).toEqual(["first", "second", "raw"]);
    await upgraded(f);
    await expectReplay(f, planHash, false);
    expect(await imports(f)).toEqual(results);
  }, CYCLE);

  it("when the pending witness is published but not durable: nothing is written, and after the resume a new plan is repaired and upgraded", async () => {
    const f = installation(shape), { planHash } = await propose(f), rows = live(f, exact), injected = atWitness(f, "pending", "sync");
    const error = await refusal(f, () => repair(f, planHash));
    vi.restoreAllMocks();
    expect(injected()).toBe(true);
    expect(error).toMatchObject({ code: "project_ids_outcome_uncertain", nextStep: "auth fence resume", committed: false, state: "fenced" });
    expect(witness(f)).toMatchObject({ format: 2, state: "pending", upgrade: { plan: planHash } });
    expect(live(f, exact)).toEqual(rows);
    await expectFenced(f, planHash);
    resume(f);
    expect(evidence(f)).toEqual({ state: "absent" });
    await repaired(f);
    await upgraded(f);
  }, CYCLE);

  it("when the pending witness is not published, the same plan applies; when its output is then lost, the evidence answers with and without the plan file", async () => {
    const f = installation(shape), { planHash } = await propose(f), plan = readFileSync(planFile(f)), before = observed(f), injected = atWitness(f, "pending", "rename");
    const error = await refusal(f, () => repair(f, planHash));
    vi.restoreAllMocks();
    expect(injected()).toBe(true);
    expect(error).toMatchObject({ code: "project_ids_witness_unchanged", nextStep: "project-ids apply", committed: false, state: "upgrade_needed" });
    expect(observed(f)).toEqual(before);

    expect(await repair(f, planHash)).toMatchObject({ alreadyApplied: false, planRemoved: true });
    await expectReplay(f, planHash, true);
    writeFileSync(planFile(f), plan, { mode: 0o600 });
    await expectReplay(f, planHash, false);
    expect(readFileSync(planFile(f))).toEqual(plan);
    // A plan file that cannot be read is no reason to doubt the evidence, nor is it removed.
    writeFileSync(planFile(f), "{");
    await expectReplay(f, planHash, false);
  }, CYCLE);
});

describe.each(SHAPES)("damaged evidence of a project ID repair at schema %i", shape => {
  it("stops the replay, the listing, a new plan and the upgrade, each without a write, whatever part is damaged", async () => {
    const f = installation(shape), { planHash } = await repaired(f), forged = "f".repeat(64), chunk = PROJECT_ID_REPAIR_EVENTS.chunk, applied = PROJECT_ID_REPAIR_EVENTS.applied;
    const setting = (database: Database.Database, sql: string, ...values: unknown[]) => database.prepare(`${sql} WHERE key=?`).run(...values, PROJECT_ID_REPAIR_SETTING);
    const damages: [string, (database: Database.Database) => unknown][] = [
      ["evidence_damaged", database => database.prepare("UPDATE controller_audit_events SET details_json=replace(details_json,'ops-room','oops-room') WHERE event_type=?").run(chunk)],
      ["events_mismatch", database => database.prepare("DELETE FROM controller_audit_events WHERE event_type=?").run(chunk)],
      ["events_mismatch", database => database.prepare("DELETE FROM controller_audit_events WHERE event_type=?").run(applied)],
      ["receipt_missing", database => setting(database, "DELETE FROM controller_settings")],
      ["receipt_malformed", database => setting(database, "UPDATE controller_settings SET value_json='{'")],
      ["applied_event_mismatch", database => setting(database, "UPDATE controller_settings SET value_json=replace(value_json,?,?)", planHash, forged)],
      ["old_id_present", database => database.prepare("UPDATE knowledge_import_batches SET target_project_id=? WHERE id='first'").run(ACTIVE)],
      ["results_changed", database => database.exec("UPDATE knowledge_import_batches SET total_items=1,cursor=1 WHERE id='second'")],
    ];
    const intact = saved(f);
    for (const [reason, damage] of damages) {
      edit(f, damage);
      // The hash a forged receipt names is confirmed no more than the real one.
      for (const command of [() => repair(f, planHash), () => repair(f, forged), () => imports(f), () => propose(f)]) {
        const error = await refusedUnchanged(f, command);
        expect(error, reason).toMatchObject({ code: "project_ids_evidence_refused", nextStep: "none", committed: false });
        expect(findings(error), reason).toEqual([reason]);
      }
      const error = await refusedUnchanged(f, () => inspectUpgrade(f.paths));
      expect(error, reason).toMatchObject({ code: "upgrade_project_repair_evidence", nextStep: "none", details: { findings: [{ problem: expect.stringContaining(`(${reason})`) }] } });
      intact();
    }

    // A project outside the grammar that was not repaired: there is no second repair, and the first one is not confirmed.
    edit(f, database => database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES('left behind','Fixture','active',1,?,?)").run(AT, AT));
    for (const command of [() => repair(f, planHash), () => propose(f, [{ from: "left behind", to: "left-behind" }])]) expect(findings(await refusedUnchanged(f, command))).toEqual(["invalid_ids_remain"]);
    intact();

    // Each refusal came from its damage alone.
    await expectReplay(f, planHash, true);
    await upgraded(f);
    const complete = saved(f);
    edit(f, database => database.prepare("DELETE FROM knowledge_import_origins WHERE source_id='hub'").run());
    for (const command of [() => repair(f, planHash), () => imports(f)]) expect(findings(await refusedUnchanged(f, command))).toEqual(["origins_missing"]);
    expect(await refusedUnchanged(f, () => inspectUpgrade(f.paths))).toMatchObject({ code: "upgrade_project_repair_evidence" });
    complete();
    await expectReplay(f, planHash, true);
  }, CYCLE);
});

describe.each(SHAPES)("a restore around a project ID repair from schema %i", shape => {
  it("of the backup from before it: the repair is undone, the old approval is void, and a new ID that a later schedule names is refused", async () => {
    const f = installation(shape), { planHash, backup } = await repaired(f);
    expectRepairBackup(f, basename(backup), shape);
    // The schedule files are not part of the database backup: this one was written after the repair.
    writeSchedule(f, "ops-room");
    const ledger = sha(ledgerFile(f));
    restore(f, backup);
    await expectFenced(f, planHash);
    resume(f);

    expect(live(f, projectIds)).toEqual([...PROJECT_IDS].sort());
    expect(evidence(f)).toEqual({ state: "absent" });
    expect(origins(f)).toEqual([]);
    const error = await refusedUnchanged(f, () => repair(f, planHash));
    expect(error).toMatchObject({ code: "project_ids_plan_invalid", nextStep: "project-ids inspect", committed: false });
    expect(findings(error)).toEqual(["plan_missing"]);
    const blocked = inspectUpgrade(f.paths);
    expect(blocked).toMatchObject({ state: "upgrade_needed", nextStep: "project-ids inspect", projectIds: { count: 2 } });
    expect(blocked).not.toHaveProperty("planHash");

    expect(await refusedUnchanged(f, () => propose(f))).toMatchObject({ code: "project_ids_schedule_refused", nextStep: "project-ids inspect" });
    const second = await repaired(f, OTHER_MAPPING);
    await upgraded(f, OTHER_MAPPING);
    await expectReplay(f, second.planHash, true);
    expect(sha(ledgerFile(f))).toBe(ledger);
  }, CYCLE);

  it("of a backup from after it: the evidence still confirms the repair, and the upgrade adds the origins or finds them equal", async () => {
    const f = installation(shape), { planHash } = await repaired(f), listed = await imports(f), preUpgrade = await upgraded(f);
    expect(basename(preUpgrade)).toMatch(new RegExp(`^pre-upgrade-v${shape}-`));
    const stored = evidence(f), recorded = live(f, exact).knowledge_import_origins, ordinary = join(f.root, "ordinary");
    expect(Object.keys(recorded)).toHaveLength(3);
    const store = new SqliteStateStore(f.paths.databasePath);
    try { await createControllerBackup(store, ordinary, { applicationVersion: "0.0.0-fixture", attachmentDirectory: f.paths.knowledgeAttachmentDirectory }); } finally { store.close(); }

    // From before the upgrade: the evidence without its origins.
    restore(f, preUpgrade);
    await expectFenced(f, planHash);
    resume(f);
    expect(evidence(f)).toEqual({ ...stored, missingOrigins: 3 });
    expect(origins(f)).toEqual([]);
    await expectReplay(f, planHash, true);
    expect(await imports(f)).toEqual(listed);
    await upgraded(f);

    // From after it: the quarantine and the next upgrade leave the origins, row by row.
    restore(f, ordinary);
    await expectFenced(f, planHash);
    resume(f);
    expect(live(f, exact).knowledge_import_origins).toEqual(recorded);
    expect(evidence(f)).toEqual(stored);
    await expectReplay(f, planHash, true);
    await upgraded(f);
    expect(live(f, exact).knowledge_import_origins).toEqual(recorded);
    expect(await imports(f)).toEqual(listed);
    await expectReplay(f, planHash, true);
  }, CYCLE);
});

describe("a project ID repair after a fence establishment", () => {
  it("repairs a schema-40 installation once it is established, writes no origin before the upgrade, and upgrades it", async () => {
    const f = directories();
    mkdirSync(f.paths.dataDirectory, { mode: 0o700 });
    const database = unmanagedFixtureDatabase(f.paths.databasePath);
    try { database.exec(readFileSync(new URL("../infrastructure/sqlite/fixtures/schema-v40.sql", import.meta.url), "utf8")); seed(database); } finally { database.close(); }
    chmodSync(f.paths.databasePath, 0o600);
    // Without a fence no repair is planned.
    expect(await refusedUnchanged(f, () => propose(f))).toMatchObject({ code: "upgrade_wrong_state", nextStep: "auth fence establish", state: "pre_fence" });
    const { preflight } = maintainSecurityFence(f.paths, { action: "inspect" });
    expect(maintainSecurityFence(f.paths, { action: "establish", expect: preflight })).toMatchObject({ trusted: true, quarantined: false, schemaVersion: SUPPORTED_SCHEMA_VERSION });

    const { planHash, backup } = await repaired(f);
    expectRepairBackup(f, basename(backup), SUPPORTED_SCHEMA_VERSION);
    expect(live(f, markerState)).toBe("pending");
    expect(origins(f)).toEqual([]);
    await expectReplay(f, planHash, true);
    await upgraded(f);
    await expectReplay(f, planHash, true);
  }, CYCLE);
});
