// test-tier: heavy (file fixtures and full upgrade cycles)
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  calculateHubImportPlanHash, executeLocalHubImport,
  type ExecuteHubImportInput, type HubImportBatch, type HubImportMapping, type HubImportPlan,
} from "@/server/modules/knowledge";
import { executeHubImport } from "@/server/modules/knowledge/hub-import-history-fixture";
import { OPERATOR_PRINCIPAL_ID, type CredentialAuthenticatedPrincipal } from "@/server/modules/identity";
import { knowledgeAuthority } from "../../../../tests/support/stored-state";
import { applyProjectIdRepair, applyUpgrade, inspectProjectIdImports, inspectProjectIdRepair, inspectUpgrade } from "../../bootstrap/upgrade-maintenance";
import { acquireControllerLock, type ControllerLock } from "../../controller-lock";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { ownedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { legacyOwnerActor, seedLegacyOwner } from "./fixtures/legacy-identity";
import { openStoreAt49 } from "./fixtures/released-schema";
import { tokenModeIdentity } from "./fixtures/token-mode-identity";
import { hubImportRecordId } from "./hub-import-ownership";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { OPERATOR_AUTHORITY_COLUMNS } from "./operator-principal-migration";
import { securityFenceRoot } from "./security-fence";
import { maintainSqliteSecurityFence } from "./security-maintenance";
import { SqliteStateStore } from "./sqlite-state-store";

/**
 * Hub imports across the offline project ID repair and the explicit upgrade:
 * what an earlier release imported under an old project ID, read by the
 * operator, replayed by its author and imported again by the operator.
 *
 * Synthetic data in directories of its own for each test. The maintenance
 * runs through its real composition. The historical records are written by the
 * store's own import at schema 49; only the batch rows are inserted, because
 * the importer no longer begins a batch for such a project ID. The former
 * author acts through the test-only history fixture alone.
 */
const CYCLE = 60_000;
const SHAPES = [49, SUPPORTED_SCHEMA_VERSION] as const;
/** As a released archive import could store it: a leading U+FEFF, a space and a U+0000 are part of the ID. */
const OLD = "\ufeffLegacy ops\u0000room", NEW = "ops-room", NAME = "Operations";
/** The path an import recorded for its source; the listing never shows it. */
const REPOSITORY = "/srv/synthetic-hub-7f3a";
const HUB = "hub", NOTES = "notes hub", OTHER = "other hub";
const [V1, V2, V3, V4, V5] = ["1", "2", "3", "4", "5"].map(digit => digit.repeat(40)) as [string, string, string, string, string];
const [FIRST, SECOND, LATER, NOW] = [1, 2, 3, 28].map(day => `2026-12-${String(day).padStart(2, "0")}T10:00:00.000Z`) as [string, string, string, string];
const EXPLICIT = "release import 7";

const roots: string[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const derivedBatch = (plan: HubImportPlan, projectId: string) => `hub-import:${sha(`${plan.planId}\0${projectId}`).slice(0, 24)}`;

function mapping(path: string, kind: HubImportMapping["sourceKind"], target: HubImportMapping["targetKind"], payload: Record<string, unknown>): HubImportMapping {
  return { sourcePath: path, sourceKind: kind, targetKind: target, legacyId: String(payload.id ?? path), disposition: "mapped", sourceSha256: "a".repeat(64), size: 10, mappedFields: Object.keys(payload), sourceOnlyFields: [], originalPayload: payload };
}
function plan(mappings: HubImportMapping[], sourceId: string, commit: string): HubImportPlan {
  const value: HubImportPlan = { formatVersion: 1, mappingVersion: 2, planId: "", planHash: "", source: { sourceId, repository: REPOSITORY, commit, backlogPath: "docs/backlog" },
    validator: { repository: "/validator", commit: "e".repeat(40), command: ["validate"], valid: true, diagnostics: [] },
    counts: { files: mappings.length, bytes: 20, tasks: 1, embeddedNotes: 0, done: 0, notes: 1, attachments: 0, documents: 0, configurations: 0, schemas: 0, derived: 0, unclassified: 0, mapped: mappings.length, sourceOnly: 0, skipped: 0, missing: 0, conflicts: 0, unresolvedRelations: 0 },
    mappings, missing: [], conflicts: [], unresolvedRelations: [], guarantees: { dataWritten: false, sourceReadFromCommit: true, importedRepositoryScriptsExecuted: false } };
  value.planHash = calculateHubImportPlanHash(value);
  value.planId = `hub:${sourceId}:${commit}:${value.planHash.slice(0, 16)}`;
  return value;
}
const TASK_A = "docs/backlog/feature/A.json", TASK_B = "docs/backlog/feature/B.json", COMPLETED = "docs/backlog/done/C.json";
const task = (path: string, id: string, title: string, more: Record<string, unknown> = {}) => mapping(path, "task", "task", { id, title, ...more });
/** The attachment of a version. No two versions share its bytes, so an import that got as far as its file leaves a new one. */
const proof = (sourceId: string, commit: string) => Buffer.from(`proof of ${sourceId} at ${commit}`);
/** Every kind of record an import writes: tasks, a completion, a comment with its thread, a note, its attachment and the relations. */
function version(sourceId: string, commit: string): HubImportPlan {
  const bytes = proof(sourceId, commit);
  return plan([
    task(TASK_A, "A", `First ${commit}`, { links: { related_ids: ["B"] } }),
    task(TASK_B, "B", "Second"),
    mapping(`${TASK_A}#notes/0`, "task_note", "historical_comment", { id: "A:note:0", text: "Context" }),
    mapping(COMPLETED, "done", "task_completion", { id: "DONE-C", item_id: "C", title: "Third", summary: "Shipped", followup_ids: ["B"] }),
    mapping("docs/backlog/notes/N/note.json", "note", "memory", { id: "N", title: "Note", body: "Body" }),
    { sourcePath: "docs/backlog/notes/N/proof.txt", sourceKind: "attachment", targetKind: "attachment", legacyId: null, disposition: "mapped", sourceSha256: sha(bytes), size: bytes.byteLength, mappedFields: [], sourceOnlyFields: [] },
  ], sourceId, commit);
}
/** A comment without its task: its publication fails. */
const failing = () => plan([mapping("docs/backlog/feature/missing.json#notes/0", "task_note", "historical_comment", { id: "missing:note:0", text: "Orphan" })], HUB, V2);
const waiting = () => plan([task(TASK_A, "A", "Waiting first"), task(TASK_B, "B", "Waiting second")], HUB, V3);

/** Runs offline on a closed database. */
function read<T>(paths: AppPaths, operation: (database: Database.Database) => T): T {
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return operation(database); } finally { database.close(); }
}

/** The tables of the fixture that name the project, with the column that does. */
const NAMED_BY = {
  knowledge_projects: "id", knowledge_project_grants: "project_id", knowledge_import_batches: "target_project_id", knowledge_import_sources: "project_id", knowledge_tasks: "project_id",
  knowledge_threads: "project_id", knowledge_replies: "project_id", knowledge_memories: "project_id", knowledge_relations: "project_id", knowledge_attachments: "project_id",
} as const;
type Rows = Record<keyof typeof NAMED_BY, Record<string, unknown>[]>;
const TABLES = Object.keys(NAMED_BY) as (keyof typeof NAMED_BY)[];
const RECORD_TABLES = ["knowledge_tasks", "knowledge_threads", "knowledge_replies", "knowledge_memories", "knowledge_relations", "knowledge_attachments"] as const;
const projectRows = (database: Database.Database, projectId: string): Rows =>
  Object.fromEntries(TABLES.map(table => [table, database.prepare(`SELECT * FROM ${table} WHERE ${NAMED_BY[table]}=? ORDER BY rowid`).all(projectId)])) as Rows;
const renamed = (rows: Rows): Rows => Object.fromEntries(TABLES.map(table => [table, rows[table].map(row => ({ ...row, [NAMED_BY[table]]: NEW }))])) as Rows;
const origins = (database: Database.Database) => database.prepare("SELECT project_id,source_id,derivation_project_id FROM knowledge_import_origins ORDER BY source_id").raw().all();
/** One origin for each source the project had, none for one imported later. */
const ORIGINS = [[NEW, HUB, OLD], [NEW, NOTES, OLD]];

/** Who made an installation's imports: the author and method its batches record, and the writer of that author's rows. */
interface Author { readonly recorded: Pick<HubImportBatch, "actorPrincipalId" | "authenticationMethod">; readonly seed: (store: SqliteStateStore) => CredentialAuthenticatedPrincipal }
const INSTALLATION: Author = { recorded: { actorPrincipalId: "installation", authenticationMethod: "installation_token" }, seed: store => tokenModeIdentity(store, () => FIRST).installation };
/** The owner of a released installation. Its offline import took the principal and the method from the owner's session. */
const OWNER_ID = "3d1f6a52-8c0b-4e77-9a4d-5b2e90c7f118";
const OWNER: Author = {
  recorded: { actorPrincipalId: OWNER_ID, authenticationMethod: "owner_session" },
  seed: store => {
    tokenModeIdentity(store, () => FIRST);
    return legacyOwnerActor(seedLegacyOwner(ownedFixtureDatabase(store), { principalId: OWNER_ID, at: FIRST }));
  },
};

interface Original { readonly plan: HubImportPlan; readonly batch: HubImportBatch }
interface History { readonly paths: AppPaths; readonly root: string; readonly author: CredentialAuthenticatedPrincipal; readonly originals: readonly [Original, Original] }

/** Inserts the batch row as the released coordinator began it, then stages and publishes with the store's own import. */
function releasedImport(store: SqliteStateStore, paths: AppPaths, author: CredentialAuthenticatedPrincipal, value: HubImportPlan, at: string, more: { id?: string; items?: number } = {}): HubImportBatch {
  const { source, mappings } = value, id = more.id ?? derivedBatch(value, OLD), items = more.items ?? mappings.length;
  ownedFixtureDatabase(store).prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,
      expected_target_revision,actor_principal_id,authentication_method,status,cursor,total_items,created_at,updated_at)
    VALUES(?,?,?,?,?,?,?,?,?,?,?,'staging',0,?,?,?)`)
    .run(id, value.planId, value.planHash, source.sourceId, source.repository, source.commit, OLD, NAME, store.getKnowledgeProject(OLD)!.revision, author.principalId, author.authenticationMethod, mappings.length, at, at);
  const staged = mappings.slice(0, items).map(item => item.targetKind !== "attachment" ? item
    : { ...item, originalPayload: { fileName: "proof.txt", mediaType: "application/octet-stream", dataBase64: proof(source.sourceId, source.commit).toString("base64") } });
  const batch = store.stageHubImportChunk(id, 0, staged, at);
  return items < mappings.length ? batch : store.publishHubImport(id, at, paths.knowledgeAttachmentDirectory);
}

/** The quarantine of `auth fence resume`: a database of the released schema reaches the supported one with a pending upgrade. */
function resume(paths: AppPaths): void {
  const handoff = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
  rmSync(join(securityFenceRoot(paths.databasePath), "witness.json"));
  const { preflight } = maintainSqliteSecurityFence(paths, { action: "inspect" }, handoff);
  expect(maintainSqliteSecurityFence(paths, { action: "resume", expect: preflight, mode: "open" }, handoff)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: SUPPORTED_SCHEMA_VERSION });
}

/**
 * An installation of the shape whose project has an old ID and, of one source,
 * a published, a failed and a waiting import, and of another a published one
 * with a batch ID its author chose. All have one author, by default the
 * installation.
 */
function installation(shape: number, { recorded, seed }: Author = INSTALLATION): History {
  // The canonical path, as the owner and the fence use it.
  const root = realpathSync(mkdtempSync(join(tmpdir(), "project-id-repair-hub-"))); roots.push(root);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state")), store = openStoreAt49(paths.databasePath);
  let history: History;
  try {
    const author = seed(store);
    store.saveKnowledgeProject({ id: OLD, name: NAME, status: "active", revision: 1, createdAt: FIRST, updatedAt: FIRST }, "fixture");
    knowledgeAuthority(store).saveKnowledgeProjectGrant({ principalId: author.principalId, projectId: OLD, permissions: ["knowledge:read", "knowledge:write"], revokedAt: null }, author.principalId);
    const hub = version(HUB, V1), notes = version(NOTES, V1);
    const originals = [
      { plan: hub, batch: releasedImport(store, paths, author, hub, FIRST) },
      { plan: notes, batch: releasedImport(store, paths, author, notes, SECOND, { id: EXPLICIT }) },
    ] as const;
    expect(originals.map(({ batch }) => batch)).toMatchObject([1, 2].map(expectedTargetRevision => ({ status: "published", expectedTargetRevision, ...recorded })));
    expect(() => releasedImport(store, paths, author, failing(), LATER)).toThrowError(/no imported task/);
    expect(releasedImport(store, paths, author, waiting(), LATER, { items: 1 })).toMatchObject({ status: "staging", cursor: 1, totalItems: 2 });
    expect(store.getHubImport(derivedBatch(failing(), OLD))).toMatchObject({ status: "failed" });
    history = { paths, root, author, originals };
  } finally { store.close(); }
  if (shape > 49) resume(paths);
  return history;
}

const backup = ({ root }: History) => ({ directory: join(root, "maintenance"), applicationVersion: "test" });
async function repair(history: History, shape: number): Promise<void> {
  const mappingFile = join(history.root, "mapping.json");
  writeFileSync(mappingFile, JSON.stringify({ format: 1, projects: [{ from: OLD, to: NEW }] }), { mode: 0o600 });
  const { planHash, review } = inspectProjectIdRepair(history.paths, { mappingFile });
  expect(review).toMatchObject({ mappings: [{ from: OLD, to: NEW, completedImports: 2, unfinishedImports: { staging: 1, failed: 1 }, importSources: 2 }] });
  expect(await applyProjectIdRepair(history.paths, { expect: planHash }, backup(history))).toMatchObject({ state: "upgrade_needed", schemaVersion: shape, alreadyApplied: false, nextStep: "upgrade inspect" });
}
async function upgrade(history: History): Promise<void> {
  const { planHash, review } = inspectUpgrade(history.paths);
  expect(review).toMatchObject({ importOrigins: { repair: "verified", mappings: 1, sources: 2 } });
  expect(await applyUpgrade(history.paths, { expect: planHash! }, backup(history))).toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: SUPPORTED_SCHEMA_VERSION });
  expect(read(history.paths, origins)).toEqual(ORIGINS);
}
async function upgraded(shape: number): Promise<History> {
  const history = installation(shape);
  await repair(history, shape);
  await upgrade(history);
  return history;
}

/** The store and the lock as `knowledge execute-import` holds them. */
interface Session { readonly history: History; readonly store: SqliteStateStore; readonly lock: ControllerLock }
function controller<T>(history: History, operation: (session: Session) => T, open = (lock: ControllerLock) => SqliteStateStore.open(history.paths.databasePath, lock)): T {
  const lock = acquireControllerLock(history.paths.controllerLockPath);
  try {
    const store = open(lock);
    try { return operation({ history, store, lock }); } finally { store.close(); }
  } finally { lock.release(); }
}

/** Every attachment file with its content, and every directory. */
function attachments({ knowledgeAttachmentDirectory: directory }: AppPaths): Record<string, string> {
  return !existsSync(directory) ? {} : Object.fromEntries(readdirSync(directory, { recursive: true }).map(String).sort()
    .map(name => [name, lstatSync(join(directory, name)).isDirectory() ? "directory" : sha(readFileSync(join(directory, name)))]));
}
/** Every row of every table, the rows ever written on this connection, the attachments and the witness. The open database's own files are not read: closing them would drop SQLite's locks. */
function state({ history: { paths }, store }: Session) {
  const database = ownedFixtureDatabase(store), tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all() as string[];
  return {
    rows: Object.fromEntries(tables.map(table => [table, database.prepare(`SELECT * FROM "${table}"`).all()])),
    writes: database.prepare("SELECT total_changes()").pluck().get(),
    attachments: attachments(paths), witness: readFileSync(join(securityFenceRoot(paths.databasePath), "witness.json"), "utf8"),
  };
}

type Import = (session: Session, input: ExecuteHubImportInput, verify?: (value: HubImportPlan) => HubImportPlan, source?: (value: HubImportPlan) => Buffer) => HubImportBatch;
const bytesOf = (value: HubImportPlan) => proof(value.source.sourceId, value.source.commit);
const byOperator: Import = ({ store, lock }, input, verify = value => value, source = bytesOf) => executeLocalHubImport(store, lock, input, () => NOW, verify, source);
const byAuthor: Import = ({ store, history }, input, verify = value => value, source = bytesOf) => executeHubImport(store, history.author, input, () => NOW, verify, source);
/** An import into the repaired project, by default at the revision it has now. */
const into = ({ history, store }: Session, value: HubImportPlan, more: Partial<ExecuteHubImportInput> = {}): ExecuteHubImportInput =>
  ({ plan: value, targetProjectId: NEW, targetProjectName: NAME, expectedTargetRevision: store.getKnowledgeProject(NEW)!.revision, attachmentDirectory: history.paths.knowledgeAttachmentDirectory, ...more });

/** Runs an import that must neither plan its source again, read it, enter a store method that writes, nor change anything. */
function withoutEffect(session: Session, run: Import, input: ExecuteHubImportInput, check: (call: () => HubImportBatch) => void): void {
  const { store } = session, before = state(session);
  const verify = vi.fn((value: HubImportPlan) => value), source = vi.fn(bytesOf);
  const writers = [vi.spyOn(store, "beginHubImport"), vi.spyOn(store, "resetHubImport"), vi.spyOn(store, "stageHubImportChunk"), vi.spyOn(store, "publishHubImport")];
  try {
    check(() => run(session, input, verify, source));
    for (const call of [verify, source, ...writers]) expect(call).not.toHaveBeenCalled();
  } finally { for (const writer of writers) writer.mockRestore(); }
  expect(state(session)).toEqual(before);
}
const refused = (session: Session, run: Import, input: ExecuteHubImportInput, message: RegExp, code = "revision_conflict") =>
  withoutEffect(session, run, input, call => { expect(call).toThrowError(expect.objectContaining({ code, message: expect.stringMatching(message) })); });
const OTHER_AUTHOR = /^Stored import batch belongs to a different author\.$/, SAME_SOURCE = /imported before the project's ID changed/, OTHER_PLAN = /does not match the supplied plan/;

/** The stored result as its author would get it now: only the target follows the project. */
const current = (batch: HubImportBatch): HubImportBatch => ({ ...batch, targetProjectId: NEW });
/** The author gets each result back, with the batch ID it has and without one, and only at the revision it was imported at. */
function expectReplays(session: Session): void {
  for (const { plan: value, batch } of session.history.originals) {
    const { expectedTargetRevision } = batch;
    for (const batchId of [undefined, batch.id]) withoutEffect(session, byAuthor, into(session, value, { expectedTargetRevision, batchId }), call => { expect(call()).toEqual(current(batch)); });
    refused(session, byAuthor, into(session, value), OTHER_PLAN);
  }
}
const expectResultsKept = ({ history, store }: Session) => { for (const { batch } of history.originals) expect(store.getHubImport(batch.id)).toEqual(current(batch)); };

/** The listing's entry of an original result, with the project's ID at the time it is read. */
function entry({ batch }: Original, targetProjectId: string) {
  const shown = Object.fromEntries(Object.entries(batch).filter(([field]) => field !== "sourceRepository" && field !== "error"));
  return { ...shown, targetProjectId, recordedTargetProjectId: OLD, idKind: batch.id === EXPLICIT ? "explicit" : "derived", sourceRepositoryPresent: true, errorPresent: false, verified: true, failedChecks: [], notShown: [] };
}
/** The operator reads exactly the original results, whoever asks and whatever was imported since. */
function expectListed({ paths, originals }: History, targetProjectId: string, more: object): void {
  const page = inspectProjectIdImports(paths, {});
  expect(page).toMatchObject({ ...more, count: 2, offset: 0, nextOffset: null, notListed: { unpublished: 2, operator: 0 } });
  expect(page.imports).toEqual(originals.map(original => entry(original, targetProjectId)));
  expect(JSON.stringify(page)).not.toContain(REPOSITORY);
}

/** The rows of every table that gives a principal a right, and the principals themselves. */
function authority(database: Database.Database): Record<string, unknown[]> {
  const stored = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[]);
  const tables = [...OPERATOR_AUTHORITY_COLUMNS.map(([table]) => table), "role_revisions", "remote_principals"].filter(table => stored.has(table));
  expect(tables).toEqual(expect.arrayContaining(["account_grants", "knowledge_project_grants", "knowledge_role_bindings", "principal_credentials", "role_revisions"]));
  return Object.fromEntries(tables.map(table => [table, database.prepare(`SELECT * FROM ${table}`).all()]));
}
function expectOperatorHoldsNothing(database: Database.Database): Record<string, unknown[]> {
  const stored = authority(database);
  for (const [table, columns] of OPERATOR_AUTHORITY_COLUMNS) {
    for (const row of stored[table] ?? []) for (const column of columns) expect((row as Record<string, unknown>)[column], `${table}.${column}`).not.toBe(OPERATOR_PRINCIPAL_ID);
  }
  return stored;
}
function expectNoNewAuthority(database: Database.Database): void {
  const stored = expectOperatorHoldsNothing(database);
  expect(stored.account_grants).toEqual([]);
  // The one grant of the author moved with the project and was revoked by the upgrade.
  expect(stored.knowledge_project_grants).toEqual([expect.objectContaining({ principal_id: "installation", project_id: NEW, revoked_at: expect.any(String) })]);
}

describe.each(SHAPES)("the Hub imports of a project repaired at schema %i", shape => {
  it("lists the original results and returns them to their author, with the author, the record IDs and the attachments of their time", async () => {
    const history = installation(shape), { paths, author, originals } = history;
    const before = read(paths, database => projectRows(database, OLD)), files = attachments(paths);
    // The records really derive from the old ID, and every table holds some.
    for (const table of TABLES) expect(before[table], table).not.toEqual([]);
    expect(before.knowledge_tasks.map(row => row.id).sort()).toEqual([HUB, NOTES].flatMap(source => [TASK_A, TASK_B, COMPLETED].map(path => hubImportRecordId(OLD, source, path, "task"))).sort());
    expect(Object.values(files).filter(file => file !== "directory").sort()).toEqual([HUB, NOTES].map(source => sha(proof(source, V1))).sort());
    expectListed(history, OLD, { state: "upgrade_needed", schemaVersion: shape, repair: "none" });

    await repair(history, shape);
    // Only the project's ID changed: no author, method, batch, record ID or attachment.
    expect(read(paths, database => projectRows(database, NEW))).toEqual(renamed(before));
    expect(read(paths, database => Object.values(projectRows(database, OLD)).flat())).toEqual([]);
    expect(attachments(paths)).toEqual(files);
    expectListed(history, NEW, { state: "upgrade_needed", schemaVersion: shape, repair: "applied" });
    // Nobody imports before the upgrade: ordinary access is refused. A store at the released schema can still tell what a replay returns without any origin.
    expect(() => controller(history, () => undefined)).toThrowError(expect.objectContaining({ code: "upgrade_required" }));
    if (shape === 49) controller(history, expectReplays, () => openStoreAt49(paths.databasePath));

    await upgrade(history);
    controller(history, session => {
      expectReplays(session);
      expectResultsKept(session);
      // The author's unfinished imports do not continue either: their records would derive from the new ID.
      for (const value of [failing(), waiting()]) refused(session, byAuthor, into(session, value, { expectedTargetRevision: 3 }), SAME_SOURCE);
    });
    const after = read(paths, database => projectRows(database, NEW)), expected = renamed(before);
    for (const table of ["knowledge_projects", "knowledge_import_batches", "knowledge_import_sources", ...RECORD_TABLES] as const) expect(after[table], table).toMatchObject(expected[table]);
    for (const table of RECORD_TABLES) expect(new Set(after[table].map(row => row.created_by)), table).toEqual(new Set([author.principalId]));
    expect(new Set(after.knowledge_import_sources.map(row => row.batch_id))).toEqual(new Set(originals.map(({ batch }) => batch.id)));
    expect(attachments(paths)).toEqual(files);
    read(paths, expectNoNewAuthority);
    expectListed(history, NEW, { state: "current", schemaVersion: SUPPORTED_SCHEMA_VERSION, repair: "applied" });
  }, CYCLE);

  it("refuses the operator every import of a recorded source, with and without a batch ID, before any effect", async () => {
    const history = await upgraded(shape);
    controller(history, session => {
      const operator = (value: HubImportPlan, message: RegExp, more?: Partial<ExecuteHubImportInput>) => refused(session, byOperator, into(session, value, more), message);
      for (const { plan: value, batch } of history.originals) {
        // Exactly the author's import, found by its plan and target and by its ID.
        const { expectedTargetRevision } = batch;
        for (const batchId of [undefined, batch.id, "operator batch"]) operator(value, OTHER_AUTHOR, { expectedTargetRevision, batchId });
        operator(value, OTHER_AUTHOR);
        // The stored batch is not taken over for another version of its source.
        operator(version(value.source.sourceId, V4), OTHER_AUTHOR, { batchId: batch.id });
        // The old project ID opens nothing.
        refused(session, byOperator, into(session, value, { targetProjectId: OLD, expectedTargetRevision }), /^Target project ID must be/, "invalid_request");
      }
      // The unfinished imports are not resumed or reset either.
      for (const value of [failing(), waiting()]) operator(value, OTHER_AUTHOR, { expectedTargetRevision: 3 });

      // A new version: the staged item, the failed batch and the attachment files stay as they are.
      const stored = state(session).rows;
      expect(stored.knowledge_import_staging).toHaveLength(1);
      expect(stored.knowledge_import_batches).toHaveLength(4);
      for (const source of [HUB, NOTES]) {
        operator(version(source, V4), SAME_SOURCE);
        operator(version(source, V4), SAME_SOURCE, { batchId: "operator batch", chunkSize: 1 });
        operator(plan([], source, V5), SAME_SOURCE);
      }
      expectResultsKept(session);
    });
    read(history.paths, expectNoNewAuthority);
    expect(read(history.paths, origins)).toEqual(ORIGINS);
    expectListed(history, NEW, { state: "current", repair: "applied" });
  }, CYCLE);

  it("lets the operator import two versions of another source, which join neither the origins nor the original results", async () => {
    const history = await upgraded(shape), { paths } = history;
    const before = read(paths, database => ({ project: projectRows(database, NEW), authority: authority(database) })), files = attachments(paths);
    expect(before.project.knowledge_projects).toMatchObject([{ revision: 3 }]);
    controller(history, session => {
      for (const [index, commit] of [V1, V2].entries()) {
        const value = version(OTHER, commit), input = into(session, value), published = byOperator(session, input);
        expect(published).toMatchObject({ id: derivedBatch(value, NEW), status: "published", targetProjectId: NEW, expectedTargetRevision: 3 + index, actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
        expect(session.store.getKnowledgeProject(NEW)).toMatchObject({ revision: 4 + index });
        withoutEffect(session, byOperator, input, call => { expect(call()).toEqual(published); });
      }
      // The other source opened no way for a recorded one.
      refused(session, byOperator, into(session, version(HUB, V4)), SAME_SOURCE);
      expectResultsKept(session);
    });

    const after = read(paths, database => projectRows(database, NEW));
    for (const table of ["knowledge_import_batches", "knowledge_import_sources", ...RECORD_TABLES] as const) {
      const originalIds = new Set(before.project[table].map(row => row.id)), added = after[table].filter(row => !originalIds.has(row.id));
      expect(after[table].filter(row => originalIds.has(row.id)), table).toEqual(before.project[table]);
      // The second version updated the records of the first. One of the two original sources has as many.
      expect(added, table).toHaveLength(table === "knowledge_import_batches" ? 2 : before.project[table].length / 2);
      if (table !== "knowledge_import_batches" && table !== "knowledge_import_sources") for (const row of added) expect(row.created_by, table).toBe(OPERATOR_PRINCIPAL_ID);
    }
    const newTasks = [TASK_A, TASK_B, COMPLETED].map(path => hubImportRecordId(NEW, OTHER, path, "task"));
    expect(after.knowledge_tasks.map(row => row.id)).toEqual(expect.arrayContaining(newTasks));
    expect(after.knowledge_tasks.find(row => row.id === newTasks[0])).toMatchObject({ title: `First ${V2}` });
    const now = attachments(paths);
    expect(now).toMatchObject(files);
    expect(Object.values(now)).toEqual(expect.arrayContaining([V1, V2].map(commit => sha(proof(OTHER, commit)))));

    expect(read(paths, authority)).toEqual(before.authority);
    read(paths, expectNoNewAuthority);
    expect(read(paths, origins)).toEqual(ORIGINS);
    expectListed(history, NEW, { state: "current", repair: "applied" });
  }, CYCLE);
});

describe("the Hub imports of an owner whom the upgrade converts to a human account", () => {
  const owner = (database: Database.Database) => ({
    account: database.prepare("SELECT kind,status FROM remote_principals WHERE id=?").get(OWNER_ID),
    sessions: database.prepare("SELECT kind,status FROM principal_credentials WHERE principal_id=?").all(OWNER_ID),
  });
  /** Only the recorded author gets a stored result back; the operator is refused it under the new project ID and the old one. Neither runs an import. */
  function expectAuthorOnly(session: Session): void {
    expectReplays(session);
    for (const { plan: value, batch } of session.history.originals) {
      const { expectedTargetRevision } = batch;
      for (const batchId of [undefined, batch.id]) refused(session, byOperator, into(session, value, { expectedTargetRevision, batchId }), OTHER_AUTHOR);
      refused(session, byOperator, into(session, value, { targetProjectId: OLD, expectedTargetRevision }), /^Target project ID must be/, "invalid_request");
    }
    expectResultsKept(session);
  }

  it("keeps the owner, the owner_session method and the results from schema 49 through the repair and the conversion, for the operator to read only", async () => {
    const history = installation(49, OWNER), { paths } = history;
    const before = read(paths, database => projectRows(database, OLD)), files = attachments(paths);
    const unconverted = { account: { kind: "owner", status: "active" }, sessions: [{ kind: "owner_session", status: "active" }] };
    expect(read(paths, owner)).toEqual(unconverted);
    expectListed(history, OLD, { state: "upgrade_needed", schemaVersion: 49, repair: "none" });

    await repair(history, 49);
    expect(read(paths, owner)).toEqual(unconverted);
    expect(read(paths, database => projectRows(database, NEW))).toEqual(renamed(before));
    expectListed(history, NEW, { state: "upgrade_needed", schemaVersion: 49, repair: "applied" });
    controller(history, expectAuthorOnly, () => openStoreAt49(paths.databasePath));

    await upgrade(history);
    // The same principal is a human account now, and its session is history. The batches still name the owner's method.
    expect(read(paths, owner)).toEqual({ account: { kind: "human", status: "active" }, sessions: [{ kind: "owner_session", status: "revoked" }] });
    expect(read(paths, database => database.prepare("SELECT principal_id,source_status FROM owner_continuity_members").all())).toEqual([{ principal_id: OWNER_ID, source_status: "active" }]);
    controller(history, expectAuthorOnly);
    const after = read(paths, database => projectRows(database, NEW)), expected = renamed(before);
    for (const table of ["knowledge_import_batches", "knowledge_import_sources", ...RECORD_TABLES] as const) expect(after[table], table).toMatchObject(expected[table]);
    expect(attachments(paths)).toEqual(files);
    // The upgrade's one grant is the former owner's; the operator gets no right from the imports.
    const stored = read(paths, expectOperatorHoldsNothing);
    expect(stored.account_grants).toEqual([expect.objectContaining({ account_id: OWNER_ID, role: "admin", scope_kind: "installation", project_id: null })]);
    expect(stored.knowledge_project_grants).toEqual([expect.objectContaining({ principal_id: OWNER_ID, project_id: NEW, revoked_at: expect.any(String) })]);
    expectListed(history, NEW, { state: "current", schemaVersion: SUPPORTED_SCHEMA_VERSION, repair: "applied" });
  }, CYCLE);
});
