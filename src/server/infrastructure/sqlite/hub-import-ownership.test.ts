// test-tier: heavy (durable SQLite stores)
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { afterEach, describe, expect, it, vi } from "vitest";

import { acquireControllerLock, type ControllerLock } from "@/server/controller-lock";
import {
  calculateHubImportPlanHash, executeLocalHubImport,
  type ExecuteHubImportInput, type HubImportMapping, type HubImportPlan, type NewHubImportBatch,
} from "@/server/modules/knowledge";
import { executeHubImport } from "@/server/modules/knowledge/hub-import-history-fixture";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { createFencedDatabase, openStoreAt } from "./fixtures/released-schema";
import { tokenModeIdentity } from "./fixtures/token-mode-identity";
import { HubImportOwnershipQueries } from "./hub-import-ownership";
import { initializeSchema } from "./migrations";
import { SqliteStateStore } from "./sqlite-state-store";

const NOW = "2026-12-29T10:00:00.000Z";
const [V1, V2, V3] = ["1", "2", "3"].map(digit => digit.repeat(40)) as [string, string, string];
/** Project IDs of earlier releases, outside the current grammar. */
const OLD = "old name", OLD_WITH_NUL = "a\0b";
const roots: string[] = [], stores: SqliteStateStore[] = [], locks: ControllerLock[] = [];
afterEach(() => {
  locks.splice(0).forEach(lock => lock.release());
  stores.splice(0).forEach(store => store.close());
  roots.splice(0).forEach(root => rmSync(root, { recursive: true, force: true }));
});

const sha = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
function mapping(path: string, kind: HubImportMapping["sourceKind"], target: HubImportMapping["targetKind"], payload: Record<string, unknown>): HubImportMapping {
  return { sourcePath: path, sourceKind: kind, targetKind: target, legacyId: String(payload.id ?? path), disposition: "mapped", sourceSha256: "a".repeat(64), size: 10, mappedFields: Object.keys(payload), sourceOnlyFields: [], originalPayload: payload };
}
function plan(mappings: HubImportMapping[], sourceId = "hub", commit = V1): HubImportPlan {
  const value: HubImportPlan = { formatVersion: 1, mappingVersion: 2, planId: "", planHash: "", source: { sourceId, repository: "/source", commit, backlogPath: "docs/backlog" },
    validator: { repository: "/validator", commit: "e".repeat(40), command: ["validate"], valid: true, diagnostics: [] },
    counts: { files: mappings.length, bytes: 20, tasks: 1, embeddedNotes: 0, done: 0, notes: 1, attachments: 0, documents: 0, configurations: 0, schemas: 0, derived: 0, unclassified: 0, mapped: mappings.length, sourceOnly: 0, skipped: 0, missing: 0, conflicts: 0, unresolvedRelations: 0 },
    mappings, missing: [], conflicts: [], unresolvedRelations: [], guarantees: { dataWritten: false, sourceReadFromCommit: true, importedRepositoryScriptsExecuted: false } };
  value.planHash = calculateHubImportPlanHash(value);
  value.planId = `hub:${sourceId}:${commit}:${value.planHash.slice(0, 16)}`;
  return value;
}
const task = (id: string, title: string, more: Record<string, unknown> = {}) => mapping(`docs/backlog/feature/${id}.json`, "task", "task", { id, title, ...more });
const tasks = (sourceId?: string, commit?: string) => plan([task("one", `One ${commit ?? V1}`), task("two", "Two")], sourceId, commit);
const orphan = () => mapping("docs/backlog/feature/missing.json#notes/0", "task_note", "historical_comment", { id: "missing:note:0", text: "Orphan" });

const proof = (commit: string) => Buffer.from(`proof of ${commit}`);
/** Every kind of record an import writes: tasks, a completion, a comment with its thread, a note, its attachment and all three relations. */
function everything(sourceId?: string, commit = V1): HubImportPlan {
  const bytes = proof(commit);
  return plan([
    task("A", `First ${commit}`, { links: { related_ids: ["B"] } }),
    task("B", "Second"),
    mapping("docs/backlog/feature/A.json#notes/0", "task_note", "historical_comment", { id: "A:note:0", text: "Context" }),
    mapping("docs/backlog/done/C.json", "done", "task_completion", { id: "DONE-C", item_id: "C", title: "Third", summary: "Shipped", followup_ids: ["B"] }),
    mapping("docs/backlog/notes/N/note.json", "note", "memory", { id: "N", title: "Note", body: "Body" }),
    { sourcePath: "docs/backlog/notes/N/proof.txt", sourceKind: "attachment", targetKind: "attachment", legacyId: null, disposition: "mapped", sourceSha256: sha(bytes), size: bytes.byteLength, mappedFields: [], sourceOnlyFields: [] },
  ], sourceId, commit);
}
/** The mappings as the coordinator stages them: an attachment carries its bytes. */
const staged = (value: HubImportPlan) => value.mappings.map(item => item.targetKind !== "attachment" ? item
  : { ...item, originalPayload: { fileName: "proof.txt", mediaType: "application/octet-stream", dataBase64: proof(value.source.commit).toString("base64") } });

function fixture(open: (path: string) => SqliteStateStore = path => new SqliteStateStore(path)) {
  const root = mkdtempSync(join(tmpdir(), "hub-import-ownership-")); roots.push(root);
  const store = open(join(root, "state.sqlite3")); stores.push(store);
  let n = 0;
  const { installation } = tokenModeIdentity(store, () => NOW, () => `00000000-0000-4000-8000-${String(++n).padStart(12, "0")}`, () => "a".repeat(64));
  return { root, store, installation, attachments: join(root, "attachments") };
}
type Fixture = ReturnType<typeof fixture>;

const addProject = (f: Fixture, id: string) => f.store.saveKnowledgeProject({ id, name: id, status: "active", revision: 1, createdAt: NOW, updatedAt: NOW }, "fixture");
const addOrigin = (f: Fixture, projectId: string, sourceId: string, derivation = OLD) =>
  ownedFixtureDatabase(f.store).prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) VALUES (?,?,?)").run(projectId, sourceId, derivation);

/** The input of an import into `projectId`: a new project, or the stored one at its current revision. */
function input(f: Fixture, value: HubImportPlan, projectId: string, more: Partial<ExecuteHubImportInput> = {}): ExecuteHubImportInput {
  const stored = f.store.getKnowledgeProject(projectId);
  return { plan: value, targetProjectId: projectId, targetProjectName: projectId, attachmentDirectory: f.attachments, ...(stored ? { expectedTargetRevision: stored.revision } : {}), ...more };
}
const verify = vi.fn((value: HubImportPlan) => value);
const read = vi.fn((value: HubImportPlan) => proof(value.source.commit));
const execute = (f: Fixture, value: ExecuteHubImportInput) => executeHubImport(f.store, f.installation, value, () => NOW, verify, read);
const run = (f: Fixture, value: HubImportPlan, projectId: string, more?: Partial<ExecuteHubImportInput>) => execute(f, input(f, value, projectId, more));

/** The same batch as the coordinator would begin, for calls on the store itself. */
function begin(f: Fixture, value: HubImportPlan, projectId: string) {
  const requested: NewHubImportBatch = {
    id: `direct:${projectId}:${value.planHash}`, planId: value.planId, planHash: value.planHash, sourceId: value.source.sourceId, sourceRepository: value.source.repository, sourceCommit: value.source.commit,
    targetProjectId: projectId, targetProjectName: projectId, expectedTargetRevision: f.store.getKnowledgeProject(projectId)?.revision ?? null,
    actorPrincipalId: f.installation.principalId, authenticationMethod: f.installation.authenticationMethod, totalItems: value.mappings.length,
  };
  return { requested, call: () => f.store.beginHubImport(requested, NOW) };
}
function stageAll(f: Fixture, value: HubImportPlan, projectId: string) {
  const batch = begin(f, value, projectId).call();
  return f.store.stageHubImportChunk(batch.id, 0, staged(value), NOW);
}

const TABLES = ["knowledge_projects", "knowledge_project_grants", "knowledge_tasks", "knowledge_threads", "knowledge_replies", "knowledge_memories", "knowledge_relations", "knowledge_attachments",
  "knowledge_history", "knowledge_import_batches", "knowledge_import_staging", "knowledge_import_sources", "knowledge_import_origins"] as const;
/** Every row an import could touch, and every attachment file. */
function state(f: Fixture) {
  const db = ownedFixtureDatabase(f.store);
  return {
    rows: Object.fromEntries(TABLES.map(table => [table, db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
    files: existsSync(f.attachments) ? readdirSync(f.attachments, { recursive: true }).map(String).sort() : null,
  };
}
const count = (f: Fixture, table: typeof TABLES[number], projectId: string) =>
  (ownedFixtureDatabase(f.store).prepare(`SELECT count(*) count FROM ${table} WHERE project_id=?`).get(projectId) as { count: number }).count;

const SAME_SOURCE = /imported before the project's ID changed/, NOT_OWNED = /belongs to another project or import source/;
/** The call is refused with `message`, and nothing was verified, read or changed. */
function refused(f: Fixture, message: RegExp, call: () => unknown): void {
  const before = state(f);
  verify.mockClear(); read.mockClear();
  expect(call).toThrowError(expect.objectContaining({ code: "revision_conflict", message: expect.stringMatching(message) }));
  expect(verify).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
  expect(state(f)).toEqual(before);
}

describe("a new import of a source with an import origin", () => {
  const histories: Array<[string, (f: Fixture) => void]> = [
    ["has no batch or record left", () => {}],
    ["has an empty published batch", f => { expect(run(f, plan([]), "mine").status).toBe("published"); }],
    ["has a published batch with records", f => { expect(run(f, everything(), "mine").status).toBe("published"); }],
    ["has a staging batch without staged items", f => { expect(begin(f, tasks(), "mine").call().status).toBe("staging"); }],
    ["has a staging batch with staged items", f => { expect(run(f, tasks(), "mine", { chunkSize: 1 })).toMatchObject({ status: "staging", cursor: 1 }); }],
    ["has a failed batch", f => { expect(() => run(f, plan([orphan()]), "mine")).toThrow(); expect(state(f).rows.knowledge_import_batches).toMatchObject([{ status: "failed" }]); }],
    ["has records without a batch, as after a transfer", f => { run(f, tasks(), "mine"); ownedFixtureDatabase(f.store).prepare("UPDATE knowledge_import_sources SET batch_id=NULL").run(); }],
  ];

  it.each(histories)("is refused before any effect when the source %s", (_label, prepare) => {
    const f = fixture(); addProject(f, "mine"); prepare(f); addOrigin(f, "mine", "hub");
    refused(f, SAME_SOURCE, () => run(f, everything("hub", V2), "mine"));
    refused(f, SAME_SOURCE, () => run(f, plan([], "hub", V3), "mine"));
  });

  it("is refused for a stored batch that is not published, which stays as it is", () => {
    const f = fixture(); addProject(f, "mine");
    const pending = input(f, tasks(), "mine", { chunkSize: 1 }), failing = input(f, plan([orphan()], "hub", V2), "mine");
    expect(execute(f, pending).status).toBe("staging");
    expect(() => execute(f, failing)).toThrow();
    addOrigin(f, "mine", "hub");
    refused(f, SAME_SOURCE, () => execute(f, pending));
    refused(f, SAME_SOURCE, () => execute(f, failing));
  });

  it("is refused by each store method itself", () => {
    const f = fixture(); addProject(f, "mine");
    const open = begin(f, tasks(), "mine"), first = open.call();
    const complete = stageAll(f, everything("hub", V2), "mine");
    expect(complete).toMatchObject({ status: "staging", cursor: 6, totalItems: 6 });
    const failed = stageAll(f, plan([orphan()], "hub", V3), "mine");
    expect(() => f.store.publishHubImport(failed.id, NOW)).toThrow();
    expect(f.store.getHubImport(failed.id)?.status).toBe("failed");
    addOrigin(f, "mine", "hub");
    refused(f, SAME_SOURCE, open.call);
    refused(f, SAME_SOURCE, begin(f, tasks("hub", V3), "mine").call);
    refused(f, SAME_SOURCE, () => f.store.stageHubImportChunk(first.id, 0, staged(tasks()), NOW));
    refused(f, SAME_SOURCE, () => f.store.resetHubImport(failed.id, 1, NOW));
    // Incomplete, failed and complete batches alike: none is marked failed, and no attachment file appears.
    for (const id of [first.id, failed.id, complete.id]) refused(f, SAME_SOURCE, () => f.store.publishHubImport(id, NOW, f.attachments));
    expect(existsSync(f.attachments)).toBe(false);
  });

  it("leaves every other source free, over successive versions, and records no origin for it", () => {
    const f = fixture(); addProject(f, "mine");
    addOrigin(f, "mine", "hub"); addOrigin(f, "mine", "hub\0one"); addOrigin(f, "mine", "\u017ar\u00f3d\u0142o");
    const origins = state(f).rows.knowledge_import_origins;
    // Prefix twins, a twin that differs only after U+0000, and the decomposed form of the same letters.
    for (const source of ["hu", "hub2", "hub\0two", "hub\0one\0more", "z\u0301ro\u0301d\u0142o"]) {
      const before = count(f, "knowledge_tasks", "mine");
      expect(run(f, tasks(source, V1), "mine").status).toBe("published");
      expect(run(f, tasks(source, V2), "mine").status).toBe("published");
      expect(count(f, "knowledge_tasks", "mine")).toBe(before + 2);
    }
    for (const source of ["hub", "hub\0one", "\u017ar\u00f3d\u0142o"]) refused(f, SAME_SOURCE, () => run(f, tasks(source, V3), "mine"));
    expect(state(f).rows.knowledge_import_origins).toEqual(origins);
  });

  // A transfer of an earlier release stored any 1 to 160 characters as a project or source ID.
  it.each([" old", "old ", " ", "\ufeff", "\0", "\0old "])("compares historical IDs as stored, untrimmed, with the old project ID %j", derivation => {
    const f = fixture(), raw = [" hub", "hub ", "\thub", "\ufeffhub", "\0", " ", "\u00a0"]; addProject(f, "mine");
    for (const source of raw) addOrigin(f, "mine", source, derivation);
    // The trimmed ID is another source.
    expect(run(f, tasks("hub", V1), "mine").status).toBe("published");
    expect(run(f, tasks("hub", V2), "mine").status).toBe("published");
    for (const source of raw) {
      refused(f, SAME_SOURCE, begin(f, tasks(source, V3), "mine").call);
      refused(f, SAME_SOURCE, () => f.store.assertHubImportAllowed({ sourceId: source, targetProjectId: "mine" }, []));
    }
    // A new request keeps its own rule: an untrimmed source ID is invalid.
    const before = state(f);
    expect(() => run(f, tasks(" hub", V3), "mine")).toThrowError(expect.objectContaining({ code: "invalid_request" }));
    expect(state(f)).toEqual(before);
  });

  it("is free in another project", () => {
    const f = fixture(); addProject(f, "mine"); addOrigin(f, "mine", "hub");
    expect(run(f, everything(), "other").status).toBe("published");
    expect(run(f, everything("hub", V2), "other").status).toBe("published");
  });
});

describe("the replay of a published import with an import origin", () => {
  /** Publishes under an earlier ID, then names the project and the batch's target anew, as a repair does. */
  function repaired() {
    const f = fixture();
    const published = run(f, everything(), "before");
    addProject(f, "after"); addOrigin(f, "after", "hub");
    ownedFixtureDatabase(f.store).prepare("UPDATE knowledge_import_batches SET target_project_id='after' WHERE id=?").run(published.id);
    const replay: ExecuteHubImportInput = { plan: everything(), targetProjectId: "after", targetProjectName: "before", attachmentDirectory: f.attachments };
    return { f, published, replay };
  }

  it("returns the stored batch without any effect to its author", () => {
    const { f, published, replay } = repaired(), before = state(f);
    verify.mockClear(); read.mockClear();
    const expected = { ...published, targetProjectId: "after" };
    expect(execute(f, replay)).toEqual(expected);
    expect(f.store.publishHubImport(published.id, NOW, f.attachments)).toEqual(expected);
    expect(verify).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
    expect(state(f)).toEqual(before);
  });

  it("stays refused for another author, name, revision and version", () => {
    const { f, replay } = repaired();
    const lock = acquireControllerLock(join(f.root, "state", "controller.lock")); locks.push(lock);
    refused(f, /^Stored import batch belongs to a different author\.$/, () => executeLocalHubImport(f.store, lock, replay, () => NOW, verify, read));
    refused(f, /does not match the supplied plan/, () => execute(f, { ...replay, targetProjectName: "after" }));
    refused(f, /does not match the supplied plan/, () => execute(f, { ...replay, expectedTargetRevision: 1 }));
    refused(f, SAME_SOURCE, () => execute(f, { ...replay, plan: everything("hub", V2), targetProjectName: "after", expectedTargetRevision: 1 }));
  });
});

describe("a derived ID that names a record of another project or source", () => {
  const foreign: Array<[string, string]> = [
    ["a task", "UPDATE knowledge_tasks SET project_id='other'"],
    ["a thread", "UPDATE knowledge_threads SET project_id='other'"],
    ["a reply", "UPDATE knowledge_replies SET project_id='other'"],
    ["a memory", "UPDATE knowledge_memories SET project_id='other'"],
    ["an attachment", "UPDATE knowledge_attachments SET project_id='other'"],
    ["a source row", "UPDATE knowledge_import_sources SET project_id='other'"],
    ["a relation of related tasks", "UPDATE knowledge_relations SET project_id='other' WHERE type='relates_to'"],
    ["a relation of a follow-up", "UPDATE knowledge_relations SET project_id='other' WHERE type='derived_from' AND target_kind='task'"],
    ["a relation of a thread", "UPDATE knowledge_relations SET project_id='other' WHERE target_kind='thread'"],
    ["a relation between other records", "UPDATE knowledge_relations SET target_id='elsewhere' WHERE type='relates_to'"],
    ["a source row of another source", "UPDATE knowledge_import_sources SET source_id='hub'||char(0)||'2'"],
    ["a source row of another path", "UPDATE knowledge_import_sources SET source_path=source_path||'x'"],
    ["a record without its source row", "DELETE FROM knowledge_import_sources WHERE target_kind='historical_comment'"],
  ];

  it.each(foreign)("is refused for %s, before the import and inside its publication", (_label, sql) => {
    const f = fixture(); addProject(f, "other");
    run(f, everything(), "mine");
    const complete = stageAll(f, everything("hub", V2), "mine");
    const changed = ownedFixtureDatabase(f.store).prepare(sql).run().changes;
    expect(changed).toBeGreaterThan(0);
    refused(f, NOT_OWNED, () => run(f, everything("hub", V3), "mine"));
    // The staged batch keeps its items and status, and the new attachment never reaches the directory.
    refused(f, NOT_OWNED, () => f.store.publishHubImport(complete.id, NOW, f.attachments));
    expect(f.store.getHubImport(complete.id)).toEqual(complete);
  });

  it("is refused while staging, and nothing is staged", () => {
    const f = fixture(); addProject(f, "other");
    run(f, everything(), "mine");
    const next = everything("hub", V2), batch = begin(f, next, "mine").call();
    ownedFixtureDatabase(f.store).prepare("UPDATE knowledge_tasks SET project_id='other'").run();
    refused(f, NOT_OWNED, () => f.store.stageHubImportChunk(batch.id, 0, staged(next), NOW));
  });

  it("does not occur in an ordinary reimport of every kind of record", () => {
    const f = fixture();
    run(f, everything(), "mine");
    const tables = ["knowledge_tasks", "knowledge_threads", "knowledge_replies", "knowledge_memories", "knowledge_relations", "knowledge_attachments", "knowledge_import_sources"] as const;
    const before = tables.map(table => count(f, table, "mine"));
    expect(before).toEqual([3, 1, 1, 1, 3, 1, 6]);
    expect(run(f, everything("hub", V2), "mine").status).toBe("published");
    expect(tables.map(table => count(f, table, "mine"))).toEqual(before);
  });

  it("is refused when the source and path are recorded under another ID and nothing else exists", () => {
    const f = fixture();
    const only = (commit: string) => plan([{ ...mapping("docs/guide.md", "document", "external_source", {}), legacyId: null, disposition: "source_only", originalPayload: undefined }], "hub", commit);
    run(f, only(V1), "mine");
    ownedFixtureDatabase(f.store).prepare("UPDATE knowledge_import_sources SET id='historical'").run();
    refused(f, NOT_OWNED, () => run(f, only(V2), "mine"));
    expect(count(f, "knowledge_import_sources", "mine")).toBe(1);
  });
});

describe("a completion of a task stored by an earlier import", () => {
  const EARLIER = "docs/backlog/feature/one.json";
  const completion = () => plan([mapping("docs/backlog/done/one.json", "done", "task_completion", { id: "DONE-one", item_id: "one", title: "One", summary: "Shipped" })], "hub", V2);

  /** Stores tasks "one" and "two", stages a completion that names only "one", then changes the stored rows. */
  function publishRefused(path: string, change: (db: ReturnType<typeof ownedFixtureDatabase>) => number): void {
    const f = fixture();
    run(f, plan([{ ...task("one", "One"), sourcePath: path }, task("two", "Two")]), "mine");
    const complete = stageAll(f, completion(), "mine");
    expect(change(ownedFixtureDatabase(f.store))).toBe(1);
    refused(f, NOT_OWNED, () => f.store.publishHubImport(complete.id, NOW));
    expect(f.store.getHubImport(complete.id)).toEqual(complete);
  }

  it.each<[string, string]>([
    // The other task has the recorded revision, so only the derived ID tells them apart.
    ["names another task at a matching revision", "UPDATE knowledge_import_sources SET (target_id,target_revision)=(SELECT target_id,target_revision FROM knowledge_import_sources WHERE legacy_id='two') WHERE legacy_id='one'"],
    ["has an ID that its source path does not derive", "UPDATE knowledge_import_sources SET id='historical' WHERE legacy_id='one'"],
    ["has a source path that its ID does not derive from", "UPDATE knowledge_import_sources SET source_path=source_path||'x' WHERE legacy_id='one'"],
    ["is one of two task rows with that legacy ID", "UPDATE knowledge_import_sources SET legacy_id='one' WHERE legacy_id='two'"],
  ])("is refused at publication when the stored row %s", (_label, sql) => {
    publishRefused(EARLIER, db => db.prepare(sql).run().changes);
  });

  it("is refused at publication when the stored source path is not valid UTF-8", () => {
    // The byte FF reads back as U+FFFD, so the row's IDs still match the decoded path.
    const bytes = Buffer.concat([Buffer.from("docs/backlog/feature/"), Buffer.from([0xff]), Buffer.from(".json")]);
    publishRefused("docs/backlog/feature/\ufffd.json", db => db.prepare("UPDATE knowledge_import_sources SET source_path=CAST(? AS TEXT) WHERE legacy_id='one'").run(bytes).changes);
  });
});

describe("a U+0000 that gives two sources the same derived IDs", () => {
  /**
   * The records that the old project "a\0b" imported from "c", after its ID
   * became `project`. Project "a" and source "b\0c" derive the same IDs, so
   * that import writes them, and only their project and source are changed.
   */
  function historical(f: Fixture, project: string) {
    run(f, everything("b\0c"), "a");
    if (project !== "a") addProject(f, project);
    const db = ownedFixtureDatabase(f.store);
    for (const table of ["knowledge_tasks", "knowledge_threads", "knowledge_replies", "knowledge_memories", "knowledge_relations", "knowledge_attachments"]) db.prepare(`UPDATE ${table} SET project_id=?`).run(project);
    db.prepare("UPDATE knowledge_import_sources SET project_id=?,source_id='c'").run(project);
    db.prepare("UPDATE knowledge_import_batches SET target_project_id=?,source_id='c'").run(project);
  }

  it.each(["repaired", "a"])("refuses to overwrite the records of project %s, with and without its origin", project => {
    const f = fixture(); historical(f, project);
    refused(f, NOT_OWNED, () => run(f, everything("b\0c", V2), "a"));
    addOrigin(f, project, "c", OLD_WITH_NUL);
    refused(f, NOT_OWNED, () => run(f, everything("b\0c", V2), "a"));
    refused(f, SAME_SOURCE, () => run(f, everything("c", V2), project));
    // Another source with a U+0000 is unaffected.
    expect(run(f, everything("b\0d", V2), "a").status).toBe("published");
  });

  it("refuses the same IDs when the origin is all that is left", () => {
    const f = fixture(); addProject(f, "repaired"); addOrigin(f, "repaired", "c", OLD_WITH_NUL);
    refused(f, NOT_OWNED, () => run(f, tasks("b\0c"), "a"));
    refused(f, NOT_OWNED, begin(f, tasks("b\0c"), "a").call);
    expect(f.store.getKnowledgeProject("a")).toBeNull();
    // "a\0b" alone, or the parts in another order, derive other IDs.
    for (const source of ["b", "c\0b", "b\0c\0d"]) expect(run(f, tasks(source), "a").status).toBe("published");
  });

  it.each([
    ["b \0 c", "a\0b ", " c"], ["b\0\ufeffc", OLD_WITH_NUL, "\ufeffc"], ["b\0 \0c", OLD_WITH_NUL, " \0c"], ["b\0 \0c", "a\0b\0 ", "c"], ["b\0\0c", "a\0b\0", "c"],
  ])("refuses source %j for an origin from %j and %j, whose IDs are not trimmed", (source, derivation, origin) => {
    const f = fixture(); addProject(f, "repaired"); addOrigin(f, "repaired", origin, derivation);
    refused(f, NOT_OWNED, () => run(f, tasks(source), "a"));
    expect(run(f, tasks(source.replaceAll("b", "d")), "a").status).toBe("published");
  });

  it("refuses a stored batch whose source ID is not valid UTF-8", () => {
    const f = fixture(); addProject(f, "mine");
    const complete = stageAll(f, tasks("\ufffd"), "mine");
    ownedFixtureDatabase(f.store).prepare("UPDATE knowledge_import_batches SET source_id=CAST(X'FF' AS TEXT)").run();
    refused(f, NOT_OWNED, () => f.store.publishHubImport(complete.id, NOW));
  });
});

describe("the schema of the import origins", () => {
  it("imports as before below step 64", () => {
    const f = fixture(path => { createFencedDatabase(path, 63); return openStoreAt(path, 63); });
    expect(run(f, everything(), "mine").status).toBe("published");
    expect(run(f, everything("hub", V2), "mine").status).toBe("published");
  });

  it("does not take a database that lost the table for an older one", () => {
    const older = unmanagedFixtureDatabase(), damaged = unmanagedFixtureDatabase();
    try {
      initializeSchema(older, undefined, undefined, { target: 63 });
      expect(() => new HubImportOwnershipQueries(older).assertSource("mine", "hub")).not.toThrow();
      initializeSchema(damaged);
      expect(() => new HubImportOwnershipQueries(damaged).assertSource("mine", "hub")).not.toThrow();
      damaged.exec("DROP TABLE knowledge_import_origins");
      expect(() => new HubImportOwnershipQueries(damaged).assertSource("mine", "hub")).toThrow(/no such table/);
    } finally { older.close(); damaged.close(); }
  });
});
