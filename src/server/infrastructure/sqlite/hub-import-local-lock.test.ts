// test-tier: heavy (durable SQLite stores and controller lock files)
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, posix, relative, resolve } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { acquireControllerLock, type ControllerLock } from "@/server/controller-lock";
import { OPERATOR_PRINCIPAL_ID } from "@/server/modules/identity";
import * as knowledgeIndex from "@/server/modules/knowledge";
import {
  calculateHubImportPlanHash, executeLocalHubImport, HubImportLockError,
  type ExecuteHubImportInput, type HubImportMapping, type HubImportPlan,
} from "@/server/modules/knowledge";
import { executeHubImport } from "@/server/modules/knowledge/hub-import-history-fixture";
import { ownedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { tokenModeIdentity } from "./fixtures/token-mode-identity";
import { OPERATOR_AUTHORITY_COLUMNS } from "./operator-principal-migration";
import { SqliteStateStore } from "./sqlite-state-store";

const NOW = "2026-12-20T10:00:00.000Z";
const roots: string[] = [], stores: SqliteStateStore[] = [], locks: ControllerLock[] = [];
afterEach(() => {
  vi.restoreAllMocks();
  locks.splice(0).forEach(lock => lock.release());
  stores.splice(0).forEach(store => store.close());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

function mapping(path: string, kind: HubImportMapping["sourceKind"], target: HubImportMapping["targetKind"], payload: Record<string, unknown>): HubImportMapping {
  return { sourcePath: path, sourceKind: kind, targetKind: target, legacyId: String(payload.id ?? path), disposition: "mapped", sourceSha256: "a".repeat(64), size: 10, mappedFields: Object.keys(payload), sourceOnlyFields: [], originalPayload: payload };
}
function plan(mappings: HubImportMapping[], commit = "d".repeat(40)): HubImportPlan {
  const value: HubImportPlan = { formatVersion: 1, mappingVersion: 2, planId: "", planHash: "", source: { sourceId: "fixture", repository: "/source", commit, backlogPath: "docs/backlog" },
    validator: { repository: "/validator", commit: "e".repeat(40), command: ["validate"], valid: true, diagnostics: [] },
    counts: { files: mappings.length, bytes: 20, tasks: 1, embeddedNotes: 0, done: 0, notes: 1, attachments: 0, documents: 0, configurations: 0, schemas: 0, derived: 0, unclassified: 0, mapped: mappings.length, sourceOnly: 0, skipped: 0, missing: 0, conflicts: 0, unresolvedRelations: 0 },
    mappings, missing: [], conflicts: [], unresolvedRelations: [], guarantees: { dataWritten: false, sourceReadFromCommit: true, importedRepositoryScriptsExecuted: false } };
  value.planHash = calculateHubImportPlanHash(value);
  value.planId = `hub:fixture:${commit}:${value.planHash.slice(0, 16)}`;
  return value;
}

const bytes = Buffer.from("local lock proof");
const hash = createHash("sha256").update(bytes).digest("hex");
const readSource = () => bytes;
/** Every executable target kind except completions: two related tasks, a historical comment, a note and its attachment. */
function fullPlan(): HubImportPlan {
  return plan([
    mapping("docs/backlog/feature/A.json", "task", "task", { id: "A", title: "First", status: "open" }),
    mapping("docs/backlog/feature/B.json", "task", "task", { id: "B", title: "Second", links: { related_ids: ["A"] } }),
    mapping("docs/backlog/feature/A.json#notes/0", "task_note", "historical_comment", { id: "A:note:0", text: "Historical context" }),
    mapping("docs/backlog/notes/NOTE-one/note.json", "note", "memory", { id: "NOTE-one", title: "Decision", body: "Body" }),
    { sourcePath: "docs/backlog/notes/NOTE-one/proof.txt", sourceKind: "attachment", targetKind: "attachment", legacyId: null, disposition: "mapped", sourceSha256: hash, size: bytes.byteLength, mappedFields: [], sourceOnlyFields: [] },
  ]);
}
const twoTasks = (commit?: string) => plan([
  mapping("docs/backlog/feature/one.json", "task", "task", { id: "one", title: "One" }),
  mapping("docs/backlog/feature/two.json", "task", "task", { id: "two", title: "Two" }),
], commit);
const orphanPlan = () => plan([mapping("docs/backlog/feature/missing.json#notes/0", "task_note", "historical_comment", { id: "missing:note:0", text: "Orphan" })]);

function fixture() {
  const root = mkdtempSync(join(tmpdir(), "hub-import-local-lock-")); roots.push(root);
  const store = new SqliteStateStore(join(root, "state.sqlite3")); stores.push(store);
  let n = 0;
  const legacy = tokenModeIdentity(store, () => NOW, () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, () => "a".repeat(64));
  const lockPath = join(root, "state", "controller.lock");
  const lock = () => { const value = acquireControllerLock(lockPath); locks.push(value); return value; };
  return { root, store, ...legacy, lockPath, lock, attachments: join(root, "attachments") };
}
type Fixture = ReturnType<typeof fixture>;

const local = (store: SqliteStateStore, lock: unknown, input: ExecuteHubImportInput, verify: (value: HubImportPlan) => HubImportPlan = value => value, read: (value: HubImportPlan, path: string) => Buffer = readSource) =>
  executeLocalHubImport(store, lock as ControllerLock, input, () => NOW, verify, read);
const historical = (f: Fixture, input: ExecuteHubImportInput) => executeHubImport(f.store, f.identity, f.installation, input, () => NOW, value => value, readSource);
const fullInput = (f: Fixture, chunkSize = 500): ExecuteHubImportInput => ({ plan: fullPlan(), targetProjectId: "local", targetProjectName: "Local", attachmentDirectory: f.attachments, chunkSize });

function rows(store: SqliteStateStore) {
  const db = ownedFixtureDatabase(store);
  return {
    batches: db.prepare("SELECT * FROM knowledge_import_batches ORDER BY id").all() as Array<Record<string, unknown>>,
    staging: db.prepare("SELECT batch_id,ordinal FROM knowledge_import_staging ORDER BY batch_id,ordinal").all(),
    projects: db.prepare("SELECT * FROM knowledge_projects ORDER BY id").all(),
    grants: db.prepare("SELECT principal_id,project_id,permissions_json,revoked_at FROM knowledge_project_grants ORDER BY principal_id,project_id").all(),
    sources: db.prepare("SELECT id,batch_id,target_kind,target_id FROM knowledge_import_sources ORDER BY id").all(),
  };
}
/** Rows naming the reserved operator in any authority table step 56 guards (grants, roles, credentials and the rest). */
function operatorAuthority(store: SqliteStateStore): Record<string, number> {
  const db = ownedFixtureDatabase(store), result: Record<string, number> = {};
  for (const [table, columns] of OPERATOR_AUTHORITY_COLUMNS) {
    if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?").get(table)) continue;
    result[table] = (db.prepare(`SELECT count(*) count FROM ${table} WHERE ${columns.map(column => `${column}=?`).join(" OR ")}`).get(...columns.map(() => OPERATOR_PRINCIPAL_ID)) as { count: number }).count;
  }
  return result;
}
const noOperatorAuthority = (store: SqliteStateStore) => expect(Object.values(operatorAuthority(store)).every(count => count === 0)).toBe(true);
const RECORD_TABLES = ["knowledge_tasks", "knowledge_memories", "knowledge_threads", "knowledge_replies", "knowledge_relations", "knowledge_attachments"] as const;
function authors(store: SqliteStateStore, projectId: string): Record<string, string[]> {
  const db = ownedFixtureDatabase(store);
  return Object.fromEntries(RECORD_TABLES.map(table => [table, (db.prepare(`SELECT DISTINCT created_by FROM ${table} WHERE project_id=? ORDER BY created_by`).all(projectId) as Array<{ created_by: string }>).map(row => row.created_by)]));
}

describe("executeLocalHubImport under a held controller lock", () => {
  it("publishes as the reserved operator with local_lock, attributes every published row to it and grants it nothing", () => {
    const f = fixture(), lock = f.lock(), before = rows(f.store);
    noOperatorAuthority(f.store);
    const batch = local(f.store, lock, fullInput(f));
    expect(batch).toMatchObject({ status: "published", actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock", cursor: 5, totalItems: 5, error: null });
    expect(f.store.getHubImport(batch.id)).toEqual(batch);
    expect(f.store.getKnowledgeProject("local")).toMatchObject({ id: "local", name: "Local", revision: 1 });
    expect(authors(f.store, "local")).toEqual(Object.fromEntries(RECORD_TABLES.map(table => [table, [OPERATOR_PRINCIPAL_ID]])));
    const after = rows(f.store);
    expect(after.sources).toHaveLength(5);
    expect(after.sources.every(row => (row as { batch_id: string }).batch_id === batch.id)).toBe(true);
    expect(after.staging).toEqual([]);
    // No grant at all for the new project, and nothing anywhere names the operator as an authority holder.
    expect(after.grants).toEqual(before.grants);
    noOperatorAuthority(f.store);
    expect(existsSync(join(f.attachments, hash.slice(0, 2), hash))).toBe(true);
    // The import neither releases nor replaces the caller's lock.
    expect(lock.held()).toBe(true);
  });

  it("stages invisibly, resumes from the durable cursor and replays a published batch without source effects", () => {
    const f = fixture(), lock = f.lock(), input = { plan: twoTasks(), targetProjectId: "chunked", targetProjectName: "Chunked", chunkSize: 1 };
    const first = local(f.store, lock, input);
    expect(first).toMatchObject({ status: "staging", cursor: 1, totalItems: 2, actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
    expect(f.store.getKnowledgeProject("chunked")).toBeNull();
    const published = local(f.store, lock, input);
    expect(published).toMatchObject({ id: first.id, status: "published", cursor: 2, actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
    const verify = vi.fn((value: HubImportPlan) => value), read = vi.fn(readSource), begin = vi.spyOn(f.store, "beginHubImport"), before = rows(f.store);
    expect(local(f.store, lock, input, verify, read)).toEqual(published);
    expect(verify).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled(); expect(begin).not.toHaveBeenCalled();
    expect(rows(f.store)).toEqual(before);
    expect(f.store.listTasks("chunked", 25, 0).items).toHaveLength(2);
    noOperatorAuthority(f.store);
  });

  it("resumes and replays its batch under a later lock, as the same author", () => {
    const f = fixture(), input = { plan: twoTasks(), targetProjectId: "later", targetProjectName: "Later", chunkSize: 1 };
    let lock = f.lock();
    expect(local(f.store, lock, input).status).toBe("staging");
    lock.release(); lock = f.lock();
    const published = local(f.store, lock, input);
    expect(published).toMatchObject({ status: "published", actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
    lock.release(); lock = f.lock();
    expect(local(f.store, lock, input)).toEqual(published);
  });
});

describe("executeLocalHubImport without a held lock", () => {
  const refusals: Array<[string, (f: Fixture) => unknown]> = [
    ["a plain object shaped like a lock", () => ({ held: () => true, release() {} })],
    ["a structural copy of a held lock", f => ({ ...f.lock() })],
    ["an object inheriting from a held lock", f => Object.create(f.lock())],
    ["null", () => null],
    ["undefined", () => undefined],
    ["a released lock", f => { const lock = f.lock(); lock.release(); return lock; }],
    ["a lock whose file was removed", f => { const lock = f.lock(); rmSync(f.lockPath); return lock; }],
    ["a lock whose file another owner replaced", f => { const lock = f.lock(); rmSync(f.lockPath); const other = f.lock(); void other; return lock; }],
  ];

  it.each(refusals)("refuses %s before it validates, plans, looks up, reads or writes anything", (_label, make) => {
    const f = fixture(), lock = make(f), before = rows(f.store);
    const verify = vi.fn((value: HubImportPlan) => value), read = vi.fn(readSource), find = vi.spyOn(f.store, "findHubImport"), begin = vi.spyOn(f.store, "beginHubImport");
    expect(() => local(f.store, lock, fullInput(f), verify, read)).toThrowError(HubImportLockError);
    expect(() => local(f.store, lock, { ...fullInput(f), targetProjectId: " not valid" }, verify, read)).toThrowError(HubImportLockError);
    expect(verify).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled(); expect(find).not.toHaveBeenCalled(); expect(begin).not.toHaveBeenCalled();
    expect(rows(f.store)).toEqual(before);
    expect(existsSync(f.attachments)).toBe(false);
  });

  it("names the refusal without a path or stored value", () => {
    const error = new HubImportLockError();
    expect(error).toMatchObject({ code: "controller_lock_not_held", name: "HubImportLockError" });
    expect(error.message).not.toMatch(/\//);
  });

  it("refuses a lock lost during plan verification before the batch exists", () => {
    const f = fixture(), lock = f.lock(), begin = vi.spyOn(f.store, "beginHubImport"), before = rows(f.store);
    expect(() => local(f.store, lock, fullInput(f), value => { lock.release(); return value; })).toThrowError(HubImportLockError);
    expect(begin).not.toHaveBeenCalled();
    expect(rows(f.store)).toEqual(before);
  });

  it("refuses a lock lost while an approved object is read, records no failure and resumes under a new lock", () => {
    const f = fixture(), lock = f.lock();
    expect(() => local(f.store, lock, fullInput(f), undefined, () => { rmSync(f.lockPath); return bytes; })).toThrowError(HubImportLockError);
    const stored = rows(f.store);
    expect(stored.batches).toMatchObject([{ status: "staging", cursor: 0, error: null, actor_principal_id: OPERATOR_PRINCIPAL_ID, authentication_method: "local_lock" }]);
    expect(stored.staging).toEqual([]);
    expect(f.store.getKnowledgeProject("local")).toBeNull();
    lock.release();
    expect(local(f.store, f.lock(), fullInput(f))).toMatchObject({ status: "published", actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
    noOperatorAuthority(f.store);
  });

  it("refuses a lock lost after staging before publication commits, and leaves the batch staging rather than failed", () => {
    const f = fixture(), lock = f.lock(), stage = f.store.stageHubImportChunk.bind(f.store);
    vi.spyOn(f.store, "stageHubImportChunk").mockImplementation((...args) => { const result = stage(...args); lock.release(); return result; });
    const input = { plan: twoTasks(), targetProjectId: "unpublished", targetProjectName: "Unpublished" };
    expect(() => local(f.store, lock, input)).toThrowError(HubImportLockError);
    const stored = rows(f.store);
    expect(stored.batches).toMatchObject([{ status: "staging", cursor: 2, total_items: 2, error: null }]);
    expect(stored.staging).toHaveLength(2);
    expect(f.store.getKnowledgeProject("unpublished")).toBeNull();
    vi.restoreAllMocks();
    expect(local(f.store, f.lock(), input)).toMatchObject({ status: "published", cursor: 2 });
    expect(rows(f.store).staging).toEqual([]);
  });

  it("at every lock check, refuses its loss without recording a failure, and a later held run reaches the uninterrupted result", () => {
    // The uninterrupted run, counting the lock checks it makes.
    const baseline = fixture(), baselineLock = baseline.lock(), counted = vi.spyOn(baselineLock, "held");
    const reference = local(baseline.store, baselineLock, fullInput(baseline));
    const checks = counted.mock.calls.length;
    // Entry, after verification, beginning, after the object read, staging, publication start, before the file, before commit, before return.
    expect(checks).toBeGreaterThanOrEqual(9);
    const expected = { project: baseline.store.exportKnowledgeProject("local"), batches: rows(baseline.store).batches, sources: rows(baseline.store).sources };
    const outcomes = new Set<string>();
    for (let lost = 1; lost <= checks; lost++) {
      const f = fixture(), lock = f.lock(), held = lock.held.bind(lock);
      let calls = 0;
      const spy = vi.spyOn(lock, "held").mockImplementation(() => ++calls < lost && held());
      expect(() => local(f.store, lock, fullInput(f)), `loss at check ${lost}`).toThrowError(HubImportLockError);
      const state = rows(f.store), batch = state.batches[0];
      expect(state.batches.every(row => row.status !== "failed" && row.error === null), `no failure at check ${lost}`).toBe(true);
      // The project exists exactly when the batch is published: publication is atomic.
      expect(Boolean(f.store.getKnowledgeProject("local")), `atomic at check ${lost}`).toBe(batch?.status === "published");
      if (!batch) expect(existsSync(f.attachments), `no file before the batch at check ${lost}`).toBe(false);
      outcomes.add(String(batch?.status ?? "none"));
      noOperatorAuthority(f.store);
      spy.mockRestore();
      expect(local(f.store, lock, fullInput(f))).toEqual(reference);
      expect({ project: f.store.exportKnowledgeProject("local"), batches: rows(f.store).batches, sources: rows(f.store).sources }, `recovered after check ${lost}`).toEqual(expected);
      noOperatorAuthority(f.store);
    }
    expect([...outcomes].sort()).toEqual(["none", "published", "staging"]);
  });
});

describe("Hub import batch authors", () => {
  const twoTaskInput = (targetProjectId: string): ExecuteHubImportInput => ({ plan: twoTasks(), targetProjectId, targetProjectName: targetProjectId, chunkSize: 1 });
  const refusedForAuthor = (run: () => unknown) => expect(run).toThrowError(expect.objectContaining({ code: "revision_conflict", message: "Stored import batch belongs to a different author." }));

  it("refuses to resume another author's staging batch before re-planning and leaves it as it was", () => {
    const f = fixture(), input = twoTaskInput("installation-staging");
    expect(historical(f, input)).toMatchObject({ status: "staging", cursor: 1, actorPrincipalId: "installation", authenticationMethod: "installation_token" });
    const before = rows(f.store), lock = f.lock(), verify = vi.fn((value: HubImportPlan) => value), begin = vi.spyOn(f.store, "beginHubImport");
    refusedForAuthor(() => local(f.store, lock, input, verify));
    // Named by its batch ID too: the stored batch is found and refused, never adopted.
    refusedForAuthor(() => local(f.store, lock, { ...input, batchId: before.batches[0]!.id as string }, verify));
    expect(verify).not.toHaveBeenCalled(); expect(begin).not.toHaveBeenCalled();
    expect(rows(f.store)).toEqual(before);
    // The original author still completes it, with its own method.
    expect(historical(f, input)).toMatchObject({ status: "published", actorPrincipalId: "installation", authenticationMethod: "installation_token" });
  });

  it("refuses to replay another author's published batch and never relabels it", () => {
    const f = fixture(), input = { ...twoTaskInput("installation-published"), chunkSize: 500 };
    const published = historical(f, input), lock = f.lock(), before = rows(f.store);
    refusedForAuthor(() => local(f.store, lock, input));
    expect(f.store.getHubImport(published.id)).toEqual(published);
    expect(rows(f.store)).toEqual(before);
  });

  it("refuses to reset another author's failed batch and leaves its failure", () => {
    const f = fixture(), input: ExecuteHubImportInput = { plan: orphanPlan(), targetProjectId: "installation-failed", targetProjectName: "Failed" };
    expect(() => historical(f, input)).toThrow();
    const before = rows(f.store);
    expect(before.batches).toMatchObject([{ status: "failed", actor_principal_id: "installation", authentication_method: "installation_token" }]);
    refusedForAuthor(() => local(f.store, f.lock(), input));
    expect(rows(f.store)).toEqual(before);
  });

  it("keeps a pre-attribution legacy_unknown batch refused and labelled as it was", () => {
    const f = fixture(), input = { ...twoTaskInput("legacy-unknown"), chunkSize: 500 };
    const published = historical(f, input), db = ownedFixtureDatabase(f.store);
    db.prepare("UPDATE knowledge_import_batches SET authentication_method='legacy_unknown' WHERE id=?").run(published.id);
    const before = rows(f.store);
    refusedForAuthor(() => local(f.store, f.lock(), input));
    expect(f.store.getHubImport(published.id)).toMatchObject({ actorPrincipalId: "installation", authenticationMethod: "legacy_unknown", status: "published" });
    expect(rows(f.store)).toEqual(before);
  });

  it("refuses the historical path on an operator batch, which keeps its author and method", () => {
    const f = fixture(), input = twoTaskInput("operator-staging");
    expect(local(f.store, f.lock(), input)).toMatchObject({ status: "staging", actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
    const before = rows(f.store);
    refusedForAuthor(() => historical(f, input));
    expect(rows(f.store)).toEqual(before);
  });

  it("keeps the historical installation grant, gives the operator none, and leaves earlier records and batches unrelabelled on an operator reimport", () => {
    const f = fixture();
    const first = historical(f, { plan: twoTasks(), targetProjectId: "shared", targetProjectName: "Shared", chunkSize: 500 });
    expect(first).toMatchObject({ status: "published", actorPrincipalId: "installation" });
    const grants = rows(f.store).grants as Array<{ principal_id: string; project_id: string }>;
    expect(grants.filter(grant => grant.project_id === "shared").map(grant => grant.principal_id)).toEqual(["installation"]);
    const revision = f.store.getKnowledgeProject("shared")!.revision;
    const rehashed = plan([
      mapping("docs/backlog/feature/one.json", "task", "task", { id: "one", title: "One, changed" }),
      mapping("docs/backlog/feature/two.json", "task", "task", { id: "two", title: "Two" }),
    ], "c".repeat(40));
    const second = local(f.store, f.lock(), { plan: rehashed, targetProjectId: "shared", targetProjectName: "Shared", expectedTargetRevision: revision });
    expect(second).toMatchObject({ status: "published", actorPrincipalId: OPERATOR_PRINCIPAL_ID, authenticationMethod: "local_lock" });
    expect(second.id).not.toBe(first.id);
    expect(f.store.getHubImport(first.id)).toEqual(first);
    expect(f.store.getKnowledgeProject("shared")!.revision).toBe(revision + 1);
    expect(f.store.listTasks("shared", 25, 0).items.map(task => task.title).sort()).toEqual(["One, changed", "Two"]);
    // An updated record keeps its original author; the import source names the newer batch.
    expect(authors(f.store, "shared").knowledge_tasks).toEqual(["installation"]);
    expect(rows(f.store).grants).toEqual(grants);
    noOperatorAuthority(f.store);
  });
});

/**
 * The repository's source inventory for the reachability guards below:
 * `src`, `packages`, `scripts` and `tests`, without build or dependency
 * trees. `unmounted.test.ts` already fails on any non-literal module
 * specifier outside its allowlist, so the literal specifiers read here are
 * every static edge.
 */
const REPOSITORY = resolve(".");
const INVENTORY = ["src", "packages", "scripts", "tests"];
const SKIPPED = new Set(["node_modules", ".git", ".next", "dist", "out", "build", "coverage", ".turbo", "test-results", "playwright-report"]);
const SOURCE = /\.(?:[cm]?[jt]sx?)$/;
const EXECUTION = "src/server/modules/knowledge/hub-import-execution.ts";
const INDEX = "src/server/modules/knowledge/index.ts";
const HISTORY_FIXTURE = "src/server/modules/knowledge/hub-import-history-fixture.ts";
const THIS_FILE = "src/server/infrastructure/sqlite/hub-import-local-lock.test.ts";
/** The six suites and the crash worker that still create batches of earlier authors and methods. */
const HISTORY_CONSUMERS = [
  "src/server/attachment-backup.test.ts",
  "src/server/infrastructure/sqlite/durable-attachments.test.ts",
  "src/server/infrastructure/sqlite/fixtures/attachment-crash-worker.ts",
  "src/server/infrastructure/sqlite/hub-import-execution.test.ts",
  THIS_FILE,
  "src/server/modules/operations/adapters/sqlite-resolver.test.ts",
];

function inventory(): string[] {
  const files: string[] = [];
  const walk = (directory: string) => {
    for (const entry of readdirSync(join(REPOSITORY, directory), { withFileTypes: true })) {
      const path = posix.join(directory, entry.name);
      if (entry.isDirectory()) { if (!SKIPPED.has(entry.name)) walk(path); }
      else if (entry.isFile() && SOURCE.test(entry.name)) files.push(path);
    }
  };
  for (const directory of INVENTORY) if (existsSync(join(REPOSITORY, directory))) walk(directory);
  return files.sort();
}

/** Test files, fixture directories and `*-fixture` modules, and the test trees: never production. */
const testOnly = (file: string) => /\.test\.[cm]?[jt]sx?$/.test(file) || /(^|\/)(fixtures|test|tests)\//.test(file) || /(^|[/-])fixture\.[cm]?[jt]sx?$/.test(file);

const SPECIFIER = /(?:\bfrom\s*|\bimport\s*\(\s*|\bimport\s+|\brequire\s*\(\s*|\brequire\.resolve\s*\(\s*|\bimport\.meta\.resolve\s*\(\s*)["'`]([^"'`\n]+)["'`]/g;
const EXTENSIONS = ["", ".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs", "/index.ts", "/index.tsx", "/index.js", "/index.mjs"];
function resolveSpecifier(from: string, specifier: string): string | null {
  const base = specifier.startsWith("@/") ? join(REPOSITORY, "src", specifier.slice(2))
    : specifier.startsWith(".") ? join(REPOSITORY, dirname(from), specifier) : null;
  if (!base) return null;
  const candidates = EXTENSIONS.map(extension => base + extension);
  if (/\.[cm]?js$/.test(base)) candidates.push(base.replace(/js$/, "ts"));
  const found = candidates.find(candidate => existsSync(candidate) && statSync(candidate).isFile());
  return found ? relative(REPOSITORY, found).replaceAll("\\", "/") : null;
}

/** Every resolved local import edge, as importer → imported files. */
function importGraph(files: string[]): Map<string, Set<string>> {
  const graph = new Map<string, Set<string>>();
  for (const file of files) {
    const edges = new Set<string>();
    for (const match of readFileSync(join(REPOSITORY, file), "utf8").matchAll(SPECIFIER)) {
      const target = resolveSpecifier(file, match[1]!);
      if (target) edges.add(target);
    }
    graph.set(file, edges);
  }
  return graph;
}
const importersOf = (graph: Map<string, Set<string>>, target: string) => [...graph].filter(([, edges]) => edges.has(target)).map(([file]) => file).sort();
/** Every file that reaches `target` through one or more imports. */
function reaching(graph: Map<string, Set<string>>, target: string): string[] {
  const reached = new Set<string>(), pending = [target];
  while (pending.length) {
    const current = pending.pop()!;
    for (const importer of importersOf(graph, current)) if (!reached.has(importer)) { reached.add(importer); pending.push(importer); }
  }
  return [...reached].sort();
}

describe("the production entry point of Hub import execution", () => {
  const files = inventory();
  const graph = importGraph(files);

  it("is executeLocalHubImport: the module index offers no credential-based or author-supplied coordinator", () => {
    expect(knowledgeIndex.executeLocalHubImport).toBe(executeLocalHubImport);
    for (const name of ["executeHubImport", "runHubImportAsAuthor", "runHubImport"]) expect(name in knowledgeIndex, name).toBe(false);
    expect(readFileSync(join(REPOSITORY, INDEX), "utf8")).not.toMatch(/\b(executeHubImport|runHubImportAsAuthor|hub-import-history-fixture)\b/);
  });

  it("keeps the historical credential-based fixture out of every production source, directly and transitively", () => {
    const reached = reaching(graph, HISTORY_FIXTURE);
    // The scan sees the known consumers, so an empty result cannot pass by mistake.
    expect(reached).toEqual(expect.arrayContaining(HISTORY_CONSUMERS));
    expect(reached.filter(file => !testOnly(file))).toEqual([]);
    expect(testOnly(HISTORY_FIXTURE)).toBe(true);
  });

  it("lets only the module index and the historical fixture import the coordinator module, and only they name the private coordinator", () => {
    expect(importersOf(graph, EXECUTION)).toEqual([INDEX, HISTORY_FIXTURE].sort());
    // A file of any kind, tests included, that names the private coordinator: only its definition, the fixture and this guard.
    const naming = files.filter(file => /\brunHubImportAsAuthor\b/.test(readFileSync(join(REPOSITORY, file), "utf8")));
    expect(naming).toEqual([EXECUTION, HISTORY_FIXTURE, THIS_FILE].sort());
  });

  it("finds no production source that names the historical executeHubImport", () => {
    const offenders = files.filter(file => !testOnly(file) && /\bexecuteHubImport\b/.test(readFileSync(join(REPOSITORY, file), "utf8")));
    expect(offenders).toEqual([]);
    expect(files).toContain("src/cli/knowledge-management.ts");
  });
});
