import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { hasImportOrigins, importUtf8 } from "./knowledge-origin-reads";
import { KnowledgeQueries, replyReadSql } from "./knowledge-queries";
import { importedRecordId, verifiedThreadSourceSql } from "./knowledge-thread-presentation";
import { inspectSchema } from "./schema-inspection";

/**
 * Reads of imported records whose project got another ID. The records are
 * written here as the released importer wrote them, the repair is a synthetic
 * one ({@link repair}), and every read goes through the real query layer.
 */
const databases: Database.Database[] = [];
afterEach(() => { vi.restoreAllMocks(); for (const database of databases.splice(0)) database.close(); });
function open(target: number = SUPPORTED_SCHEMA_VERSION): Database.Database {
  const database = unmanagedFixtureDatabase();
  databases.push(database);
  initializeSchema(database, undefined, candidate => { inspectSchema(candidate, target); }, { target });
  return database;
}

const NEW = "new-project", OLD = "Old project", SOURCE = "hub";
const TASK = "docs/backlog/feature/A.json", NOTE = "docs/backlog/notes/N/note.json", FILE = "docs/backlog/notes/N/files/proof.txt";
/** Out of order as text, and written latest first, so only the proven position gives this order. */
const POSITIONS = [0, 2, 10];
const COMMIT = "d".repeat(40), SHA = "a".repeat(64);
const day = (value: number) => `2026-09-${String(value).padStart(2, "0")}T10:00:00.000Z`;

const project = (database: Database.Database, id: string) => database.prepare(`INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at)
  VALUES(?,'Project','active',1,?,?)`).run(id, day(1), day(1));
const origin = (database: Database.Database, projectId: string, sourceId: string, derivation: string) =>
  database.prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) VALUES(?,?,?)").run(projectId, sourceId, derivation);

/** The IDs the importer derived for one source's records from a project ID. */
const derived = (derivation: string, sourceId: string) => {
  const id = (path: string, kind: string) => importedRecordId(derivation, sourceId, path, kind);
  return {
    id, task: id(TASK, "task"), thread: id(TASK, "thread"), relation: id(TASK, "task-thread"), memory: id(NOTE, "memory"), attachment: id(FILE, "attachment"),
    replies: POSITIONS.map(position => id(`${TASK}#notes/${position}`, "reply")),
  };
};

/** One import of a source: a task with a discussion of three comments, and a note with a file. Its IDs derive from `derivation`. */
function imported(database: Database.Database, projectId: string, sourceId: string, derivation = projectId): void {
  const ids = derived(derivation, sourceId);
  const source = (path: string, kind: string, legacyId: string | null, targetId: string, payload: unknown) => database.prepare(`INSERT INTO knowledge_import_sources
    (id,project_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,mapping_version,target_kind,target_id,original_payload_json,created_at,target_revision)
    VALUES(?,?,?,'/source',?,?,?,?,2,?,?,?,?,?)`).run(ids.id(path, "source"), projectId, sourceId, COMMIT, path, legacyId, SHA, kind, targetId,
    payload === null ? null : JSON.stringify(payload), day(1), kind === "attachment" ? null : 1);
  database.prepare(`INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at)
    VALUES(?,?,'Storage decision','Compare the stores.','open','later',1,'installation',?,?)`).run(ids.task, projectId, day(1), day(1));
  source(TASK, "task", "A", ids.task, { id: "A", title: "Storage decision", problem: ["Compare the stores."] });
  database.prepare("INSERT INTO knowledge_threads(id,project_id,title,body,revision,created_by,created_at,updated_at) VALUES(?,?,'Imported discussion: A',?,1,'installation',?,?)")
    .run(ids.thread, projectId, `Historical comments imported from ${TASK}`, day(1), day(1));
  database.prepare(`INSERT INTO knowledge_relations(id,project_id,type,source_kind,source_id,target_kind,target_id,revision,created_by,created_at)
    VALUES(?,?,'derived_from','task',?,'thread',?,1,'installation',?)`).run(ids.relation, projectId, ids.task, ids.thread, day(1));
  const reply = database.prepare("INSERT INTO knowledge_replies(id,project_id,thread_id,body,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,1,'installation',?,?)");
  POSITIONS.forEach((position, index) => {
    reply.run(ids.replies[index], projectId, ids.thread, `Comment ${position}`, day(20 - index), day(20 - index));
    source(`${TASK}#notes/${position}`, "historical_comment", `A:note:${position}`, ids.replies[index]!, { id: `A:note:${position}`, text: ` Comment ${position} `, author: `Author ${position}`, date: `2025-01-0${index + 1}` });
  });
  database.prepare(`INSERT INTO knowledge_memories(id,project_id,title,body,category,tags_json,legacy_id,sources_json,status,revision,created_by,created_at,updated_at)
    VALUES(?,?,'Storage note','Plain note','note','["store"]','N','[]','active',1,'installation',?,?)`).run(ids.memory, projectId, day(1), day(1));
  source(NOTE, "memory", "N", ids.memory, { id: "N", title: "Storage note", body: "  Plain note  " });
  database.prepare(`INSERT INTO knowledge_attachments(id,project_id,record_kind,record_id,filename,media_type,size,sha256,created_by,created_at)
    VALUES(?,?,'memory',?,'proof.txt','text/plain',5,?,'installation',?)`).run(ids.attachment, projectId, ids.memory, SHA, day(1));
  source(FILE, "attachment", null, ids.attachment, null);
}

/** Records no import wrote: a discussion that looks imported, and an answer in the imported one. */
function native(database: Database.Database, projectId: string, threadId: string): void {
  database.prepare("INSERT INTO knowledge_threads(id,project_id,title,body,revision,created_by,created_at,updated_at) VALUES('native-thread',?,'Imported discussion: A',?,1,'installation',?,?)")
    .run(projectId, `Historical comments imported from ${TASK}`, day(2), day(2));
  database.prepare("INSERT INTO knowledge_replies(id,project_id,thread_id,body,revision,created_by,created_at,updated_at) VALUES('native-reply',?,?,'New answer',1,'installation',?,?)")
    .run(projectId, threadId, day(1), day(1));
}

/** The ID repair: every row moves to the new project ID, every record keeps its own, and every source the project holds gets its origin. */
function repair(database: Database.Database, from: string, to: string): void {
  database.transaction(() => {
    project(database, to);
    for (const table of ["threads", "replies", "tasks", "memories", "relations", "attachments", "import_sources"]) {
      database.prepare(`UPDATE knowledge_${table} SET project_id=? WHERE project_id=?`).run(to, from);
    }
    database.prepare("DELETE FROM knowledge_projects WHERE id=?").run(from);
    database.prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) SELECT DISTINCT project_id,source_id,? FROM knowledge_import_sources WHERE project_id=?").run(from, to);
  })();
}

/** Every read that depends on an import source, whole. */
function reads(queries: KnowledgeQueries, projectId: string, ids: ReturnType<typeof derived>) {
  const search = (options: Parameters<KnowledgeQueries["searchKnowledge"]>[3]) => queries.searchKnowledge(projectId, 25, 0, options);
  return {
    threads: queries.listThreads(projectId, 25, 0), topic: queries.listThreads(projectId, 25, 0, { query: "storage" }), thread: queries.getThread(projectId, ids.thread),
    replies: queries.listReplies(projectId, ids.thread, 25, 0), page: queries.listReplies(projectId, ids.thread, 2, 0, ids.replies[2]),
    single: [...ids.replies, "native-reply"].map(id => queries.getReply(projectId, id)),
    legacy: ["A", "N", "A:note:0"].map(legacyId => search({ legacyId })), legacyThread: search({ legacyId: "A", kind: "thread" }),
    search: (["thread", "reply", "task", "memory"] as const).map(kind => search({ kind, query: "storage" })), all: search({}),
    memory: queries.getMemory(projectId, ids.memory), memories: queries.listMemories(projectId, 25, 0, "", true),
    attachment: queries.getAttachment(projectId, ids.attachment), attachments: queries.listAttachments(projectId, "memory", ids.memory, 25, 0),
    relations: queries.listRelations(projectId, "thread", ids.thread, 25, 0),
    destinations: queries.relationDestinations(projectId, [{ kind: "thread", id: ids.thread }, { kind: "reply", id: ids.replies[0]! }, { kind: "task", id: ids.task }, { kind: "thread", id: "native-thread" }]),
  };
}
const inProject = (value: unknown, id: string): unknown => Array.isArray(value) ? value.map(item => inProject(item, id))
  : value !== null && typeof value === "object" ? Object.fromEntries(Object.entries(value).map(([key, item]) => [key, key === "projectId" ? id : inProject(item, id)])) : value;

/** What one source's derived IDs prove: the discussion's topic, the search by its old ID, and each comment's author and position. */
function evidence(queries: KnowledgeQueries, projectId: string, ids: ReturnType<typeof derived>) {
  const presentation = queries.getThread(projectId, ids.thread)?.presentation;
  return {
    topic: presentation?.displayTitle, imported: presentation?.imported,
    legacy: queries.searchKnowledge(projectId, 25, 0, { legacyId: "A" }).items.filter(item => item.id === ids.task || item.id === ids.thread).map(item => item.kind),
    comments: ids.replies.map(id => { const reply = queries.getReply(projectId, id)?.historicalImport; return `${reply?.sourceAttribution} ${reply?.sourceOrder} ${reply?.sourceAuthor}`; }),
  };
}
const VERIFIED = { topic: "Storage decision", imported: true, legacy: ["task", "thread"], comments: POSITIONS.map(position => `verified verified Author ${position}`) };
const UNVERIFIED = { topic: "Imported discussion: A", imported: false, legacy: ["task"], comments: POSITIONS.map(() => "unverified unverified null") };

describe("import origins", () => {
  it.each([
    ["an old ID with a space", OLD, SOURCE],
    ["non-ASCII IDs", "Zażółć 😀/1", "źródło 😀"],
    ["IDs with an embedded U+0000", "old\0project", "hub\0źródło"],
    ["a stored U+FFFD", "old\ufffd", "hub\ufffd"],
  ])("reads the same records after a repair, with %s", (_name, old, sourceId) => {
    const database = open(), ids = derived(old, sourceId);
    project(database, old); imported(database, old, sourceId); native(database, old, ids.thread);
    const queries = new KnowledgeQueries(database), before = reads(queries, old, ids);
    // The evidence the comparison rests on is there before the repair.
    expect(evidence(queries, old, ids)).toEqual(VERIFIED);
    expect(before.thread?.presentation).toEqual({ displayTitle: "Storage decision", preview: "Compare the stores.", imported: true, replyCount: 4 });
    expect(before.replies.items.map(reply => reply.body)).toEqual(["Comment 0", "Comment 2", "Comment 10", "New answer"]);
    expect(before.replies.items[1]?.historicalImport).toEqual({ sourceAttribution: "verified", sourceAuthor: "Author 2", sourceDate: "2025-01-02", sourceDateStatus: "valid", sourceOrder: "verified" });
    expect(before.page).toMatchObject({ offset: 2, targetFound: true });
    expect(before.memory?.reading).toEqual({ kind: "imported-note", bodyFormat: "text", summary: null });
    expect(before.attachment?.relativePath).toBe("files/proof.txt");
    expect(before.destinations.map(item => item?.title)).toEqual(["Storage decision", "Storage decision", "Storage decision", "Imported discussion: A"]);

    repair(database, old, NEW);
    expect(reads(queries, NEW, ids)).toEqual(inProject(before, NEW));
    expect(queries.listThreads(old, 25, 0).items).toEqual([]);
    // Without the origin the same rows prove nothing.
    database.exec("DELETE FROM knowledge_import_origins");
    expect(evidence(queries, NEW, ids)).toEqual(UNVERIFIED);
  });

  it.each([49, 63])("reads a schema-%i database, which has no origins, as schema 64 does", target => {
    const [older, current] = [open(target), open()].map(database => {
      const ids = derived(OLD, SOURCE);
      project(database, OLD); imported(database, OLD, SOURCE); native(database, OLD, ids.thread);
      return { origins: hasImportOrigins(database), reads: reads(new KnowledgeQueries(database), OLD, ids) };
    });
    expect([older!.origins, current!.origins]).toEqual([false, true]);
    expect(older!.reads).toEqual(current!.reads);
  });

  it("fails on a schema-64 database that lost its origins instead of reading it as an older one", () => {
    const database = open();
    project(database, OLD); imported(database, OLD, SOURCE);
    database.exec("DROP TABLE knowledge_import_origins");
    const queries = new KnowledgeQueries(database), ids = derived(OLD, SOURCE);
    for (const read of [() => queries.listThreads(OLD, 25, 0), () => queries.getReply(OLD, ids.replies[0]!), () => queries.searchKnowledge(OLD, 25, 0, { legacyId: "A" })]) {
      expect(read).toThrow(/no such table: knowledge_import_origins/);
    }
  });

  it("applies an origin only to its own project and source", () => {
    const database = open(), foreign = "other-project", later = "hub\0later";
    project(database, "old\0a"); imported(database, "old\0a", "hub\0first");
    // Another project with the same source, and one with the same source ID up to its U+0000.
    project(database, foreign); imported(database, foreign, "hub\0first");
    const queries = new KnowledgeQueries(database), other = derived(foreign, "hub\0first"), before = reads(queries, foreign, other);
    repair(database, "old\0a", NEW);
    // After the repair the project takes another source, whose IDs derive from the new project ID.
    imported(database, NEW, later); imported(database, NEW, "hub");
    expect(database.prepare("SELECT source_id,derivation_project_id FROM knowledge_import_origins").all()).toEqual([{ source_id: "hub\0first", derivation_project_id: "old\0a" }]);
    expect(evidence(queries, NEW, derived("old\0a", "hub\0first"))).toEqual(VERIFIED);
    for (const sourceId of [later, "hub"]) expect(evidence(queries, NEW, derived(NEW, sourceId))).toEqual(VERIFIED);
    expect(reads(queries, foreign, other)).toEqual(before);
    expect(evidence(queries, foreign, other)).toEqual(VERIFIED);
  });

  it.each([
    ["the current project ID", NEW],
    ["another old ID", "Other old project"],
    ["the same ID up to its U+0000", "old\0twin"],
    ["the text of a missing value", "null"],
  ])("gives no attribution to records derived from %s", (_name, derivation) => {
    const database = open(), ids = derived(derivation, SOURCE);
    project(database, NEW); imported(database, NEW, SOURCE, derivation);
    origin(database, NEW, SOURCE, "old\0project");
    const queries = new KnowledgeQueries(database);
    expect(evidence(queries, NEW, ids)).toEqual(UNVERIFIED);
    // A note's reading and a file's path never rested on a derived ID, and an origin changes neither.
    expect(queries.getMemory(NEW, ids.memory)?.reading).toEqual({ kind: "imported-note", bodyFormat: "text", summary: null });
    expect(queries.getAttachment(NEW, ids.attachment)?.relativePath).toBe("files/proof.txt");
    expect(queries.searchKnowledge(NEW, 25, 0, { legacyId: "N" }).items.map(item => item.id)).toEqual([ids.memory]);
  });

  it("requires each source row's own ID to prove the origin", () => {
    const database = open(), ids = derived(OLD, SOURCE);
    project(database, OLD); imported(database, OLD, SOURCE); repair(database, OLD, NEW);
    const queries = new KnowledgeQueries(database), own = database.prepare("UPDATE knowledge_import_sources SET id=? WHERE target_id=?");
    // One comment's row: that comment alone, and the others still prove the topic.
    own.run("unproven", ids.replies[1]);
    expect(evidence(queries, NEW, ids)).toEqual({ ...VERIFIED, comments: ["verified verified Author 0", "unverified unverified null", "verified verified Author 10"] });
    own.run(ids.id(`${TASK}#notes/2`, "source"), ids.replies[1]);
    // The task's row: the topic, the thread's old ID and every position, but no author.
    own.run("unproven", ids.task);
    expect(evidence(queries, NEW, ids)).toEqual({ ...UNVERIFIED, comments: POSITIONS.map(position => `verified unverified Author ${position}`) });
    own.run(ids.id(TASK, "source"), ids.task);
    expect(evidence(queries, NEW, ids)).toEqual(VERIFIED);
    // A second row for one comment stays ambiguous, proven or not.
    database.prepare(`INSERT INTO knowledge_import_sources(id,project_id,source_id,source_repository,source_commit,source_path,legacy_id,source_sha256,mapping_version,target_kind,target_id,original_payload_json,created_at)
      VALUES(?,?,?,'/source',?,'other.json#notes/0','other:note:0',?,2,'historical_comment',?,'{}',?)`).run(ids.id("other.json#notes/0", "source"), NEW, SOURCE, COMMIT, SHA, ids.replies[0], day(1));
    expect(evidence(queries, NEW, ids).comments[0]).toBe("unverified unverified null");
  });

  it("does not verify through the new ID what the old one never verified", () => {
    // The hash input separates its parts with U+0000, so these two are one ID.
    expect(importedRecordId("a\0b", "c", TASK, "thread")).toBe(importedRecordId("a", "b\0c", TASK, "thread"));
    const database = open(), ids = derived("a", "b\0c");
    project(database, "a\0b"); imported(database, "a\0b", "b\0c", "a");
    const queries = new KnowledgeQueries(database);
    expect(evidence(queries, "a\0b", ids)).toEqual(UNVERIFIED);
    // The repair takes the project to exactly the ID its unproven records match.
    repair(database, "a\0b", "a");
    expect(evidence(queries, "a", ids)).toEqual(UNVERIFIED);
  });

  it("accepts no origin or source ID that is not UTF-8, although it reads back as the proven text", () => {
    const invalid = (text: string) => Buffer.concat([Buffer.from(text), Buffer.from([0xff])]);
    const database = open(), ids = derived("old\ufffd", SOURCE), byOrigin = new KnowledgeQueries(database);
    project(database, NEW); imported(database, NEW, SOURCE, "old\ufffd");
    const store = database.prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) VALUES(?,CAST(? AS TEXT),CAST(? AS TEXT))");
    store.run(NEW, Buffer.from(SOURCE), invalid("old"));
    expect(database.prepare("SELECT derivation_project_id FROM knowledge_import_origins").pluck().get()).toBe("old\ufffd");
    expect(evidence(byOrigin, NEW, ids)).toEqual(UNVERIFIED);
    database.exec("DELETE FROM knowledge_import_origins"); origin(database, NEW, SOURCE, "old\ufffd");
    expect(evidence(byOrigin, NEW, ids)).toEqual(VERIFIED);

    const second = open(), bySource = new KnowledgeQueries(second), sourceIds = derived(OLD, "hub\ufffd");
    project(second, NEW); imported(second, NEW, "hub\ufffd", OLD);
    second.prepare("UPDATE knowledge_import_sources SET source_id=CAST(? AS TEXT)").run(invalid("hub"));
    second.prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) VALUES(?,CAST(? AS TEXT),?)").run(NEW, invalid("hub"), OLD);
    expect(evidence(bySource, NEW, sourceIds)).toEqual(UNVERIFIED);
  });

  it("checks the stored bytes of all three values", () => {
    const text = Buffer.from("a\0ż"), invalid = Buffer.from([0x61, 0xff]);
    expect(importUtf8(text, text, text)).toBe(1);
    for (const values of [[invalid, text, text], [text, invalid, text], [text, text, invalid], ["a", text, text], [text, null, text]]) {
      expect(importUtf8(values[0], values[1], values[2])).toBe(0);
    }
  });

  it("looks an origin up by its key inside the one statement of a read", () => {
    const database = open(), ids = derived(OLD, SOURCE);
    project(database, OLD); imported(database, OLD, SOURCE); repair(database, OLD, NEW);
    const queries = new KnowledgeQueries(database);
    const steps = (sql: string, values: Record<string, unknown>) => (database.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(values) as Array<{ detail: string }>).map(step => step.detail);
    for (const plan of [
      steps(`WITH verified AS (${verifiedThreadSourceSql(false)}) SELECT * FROM verified`, { projectId: NEW }),
      steps(`WITH verified AS (${verifiedThreadSourceSql(true)}) SELECT * FROM verified`, { projectId: NEW, id: ids.thread }),
      steps(replyReadSql(false), { projectId: NEW, threadId: ids.thread, limit: 26, offset: 0 }),
      steps(replyReadSql(false, true), { projectId: NEW, threadId: ids.thread, targetReplyId: ids.replies[0] }),
      steps(replyReadSql(true), { projectId: NEW, replyId: ids.replies[0] }),
    ]) {
      const lookups = plan.filter(detail => /\borigin\b/.test(detail));
      expect(lookups.length).toBeGreaterThan(0);
      for (const lookup of lookups) expect(lookup).toMatch(/^SEARCH origin USING (COVERING )?INDEX sqlite_autoindex_knowledge_import_origins_1 \(project_id=\? AND source_id=\?\)/);
    }
    for (const sql of [verifiedThreadSourceSql(false, "", false), replyReadSql(false, false, false)]) expect(sql).not.toContain("knowledge_import_origins");
    const prepare = vi.spyOn(database, "prepare");
    expect(queries.listThreads(NEW, 25, 0).items).toHaveLength(1);
    expect(queries.listReplies(NEW, ids.thread, 25, 0).items).toHaveLength(3);
    expect(prepare).toHaveBeenCalledTimes(2);
  });
});
