// test-tier: heavy (many migrated SQLite stores)
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { assessTaskState, DEFAULT_ATTACHMENT_LIMITS, exportKnowledgeProject, prepareProjectImport, type KnowledgeTask, type KnowledgeThread } from "@/server/modules/knowledge";
import { taskCurrentStateSchema } from "@/shared/contracts/knowledge-task-state";
import { ownedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { createAttachment } from "./fixtures/attachment-content-fixture";
import { rowOrder } from "./fixtures/exact-rows";
import { knowledgeContent, type ContentAuthor } from "./fixtures/knowledge-content-fixture";
import { SqliteStateStore } from "./sqlite-state-store";

/** An import into a project the installation already has, and what no import ever writes. The format's own checks are in `knowledge-project-transfer.test.ts`. */
const roots: string[] = [], stores: SqliteStateStore[] = [];
afterEach(() => { for (const store of stores.splice(0)) store.close(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });

const PROJECT = "portable", T0 = "2026-09-14T10:00:00.000Z", T1 = "2026-09-14T11:00:00.000Z", T2 = "2026-09-14T12:00:00.000Z";
const WRITER: ContentAuthor = { principalId: "writer", authenticationMethod: "agent_token" };
/** The caller of an import. */
const IMPORTER: ContentAuthor = { principalId: "importer", authenticationMethod: "agent_token" };
const OWNER: ContentAuthor = { principalId: "installation", authenticationMethod: "installation_token" };
type Row = Record<string, unknown>;

function installation(name: string) {
  const root = mkdtempSync(join(tmpdir(), "knowledge-import-")); roots.push(root);
  const store = new SqliteStateStore(join(root, "state.sqlite3")); stores.push(store);
  for (const id of ["writer", "importer"]) store.savePrincipal({ id, kind: "agent", status: "active" }, "fixture");
  const objects = join(root, "objects"), database = ownedFixtureDatabase(store);
  const rows = (table: string) => database.prepare(`SELECT * FROM "${table}" ORDER BY ${rowOrder(database, table)}`).all() as Row[];
  const tables = (database.prepare("SELECT name FROM sqlite_schema WHERE type='table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map(row => row.name);
  const everything = () => Object.fromEntries(tables.map(table => [table, rows(table)]));
  const content = (author: ContentAuthor, at: string, id?: string) => knowledgeContent(store, { author, clock: () => at, ...(id ? { id: () => id } : {}) });
  const project = (id: string, projectName = name) => store.saveKnowledgeProject({ id, name: projectName, status: "active", revision: 1, createdAt: T0, updatedAt: T0 }, "fixture");
  const attach = (recordId: string, text: string) => createAttachment(store, objects, WRITER, { projectId: PROJECT, recordKind: "thread", recordId, filename: `${text}.txt`, mediaType: "text/plain", data: Buffer.from(text) });
  let exports = 0;
  const exported = async () => { const directory = join(root, `export-${exports++}`); await exportKnowledgeProject(store, PROJECT, directory, objects, { applicationVersion: "test" }); return directory; };
  /** The two steps of the operations: files and checks, then the transaction. */
  const run = async (directory: string, destination: { projectId: string } | null, limits = DEFAULT_ATTACHMENT_LIMITS) => {
    const { snapshot } = await prepareProjectImport(store, directory, objects, destination, { limits });
    return store.importKnowledgeProject(snapshot, { destination, limits, author: IMPORTER, at: T2 });
  };
  const objectCount = () => existsSync(objects) ? readdirSync(objects, { recursive: true, withFileTypes: true }).filter(entry => entry.isFile()).length : 0;
  return { root, store, database, objects, rows, tables, everything, content, project, attach, exported, run, objectCount };
}
type Installation = ReturnType<typeof installation>;

/** A project with a thread, a reply, a task about the thread, a memory of it and one attachment. */
function source() {
  const i = installation("Source"); i.project(PROJECT);
  const thread = i.content(WRITER, T0, "thread-1").thread({ projectId: PROJECT, title: "Decision", body: "Keep it." });
  i.content(WRITER, T0, "reply-1").run("create_reply", { projectId: PROJECT, threadId: thread.id, body: "Agreed." });
  let next = 0;
  const task = knowledgeContent(i.store, { author: WRITER, clock: () => T0, id: () => ["task-1", "relation-1"][next++]! })
    .run<{ value: { task: KnowledgeTask } }>("task_from_thread", { projectId: PROJECT, threadId: thread.id, title: "Do it", description: "Work" }).value.task;
  i.content(WRITER, T0, "memory-1").run("create_memory", { projectId: PROJECT, title: "Rule", body: "Text", category: "decision", tags: [], legacyId: null, sources: [{ kind: "task", id: task.id, revision: 1 }] });
  i.attach(thread.id, "one");
  return i;
}
const rewrite = (directory: string, change: (snapshot: Record<string, Row[]>, counts: Record<string, number>) => void) => {
  const data = join(directory, "project.json"), file = join(directory, "manifest.json");
  const snapshot = JSON.parse(readFileSync(data, "utf8")), manifest = JSON.parse(readFileSync(file, "utf8"));
  change(snapshot, manifest.counts);
  const bytes = Buffer.from(JSON.stringify(snapshot));
  writeFileSync(data, bytes);
  manifest.data = { ...manifest.data, size: bytes.byteLength, sha256: createHash("sha256").update(bytes).digest("hex") };
  writeFileSync(file, JSON.stringify(manifest));
};
const refusedWithoutTrace = async (i: Installation, directory: string, destination: { projectId: string } | null, reason: string, limits = DEFAULT_ATTACHMENT_LIMITS) => {
  const before = i.everything(), objects = i.objectCount();
  await expect(i.run(directory, destination, limits)).rejects.toMatchObject({ reason });
  expect(i.everything()).toEqual(before);
  expect(i.objectCount()).toBe(objects);
};

it("writes the project's protected row after the records and their history, so that a killed import seldom leaves the fence in doubt", async () => {
  const from = source(), to = installation("Target"), seen: unknown[] = [];
  to.database.function("records_so_far", { varargs: true }, (...counts: unknown[]) => { seen.push(counts); return null; });
  const count = (table: string) => `(SELECT count(*) FROM ${table} WHERE project_id=NEW.id)`;
  for (const event of ["INSERT", "UPDATE"]) to.database.exec(`CREATE TEMP TRIGGER before_project_${event} BEFORE ${event} ON main.knowledge_projects
    BEGIN SELECT records_so_far(${["knowledge_threads", "knowledge_attachments", "knowledge_history"].map(count).join(",")}); END`);
  await to.run(await from.exported(), null);
  const history = from.rows("knowledge_history").length;
  expect(seen).toEqual([[1, 1, history]]);
  expect(to.database.pragma("foreign_key_check")).toEqual([]);
  expect(to.database.pragma("defer_foreign_keys", { simple: true })).toBe(0);
  // An existing project: its revision changes after the new records.
  from.content(WRITER, T1, "thread-2").thread({ projectId: PROJECT, title: "Next", body: "More" });
  await to.run(await from.exported(), { projectId: PROJECT });
  expect(seen).toEqual([[1, 1, history], [2, 1, history + 2]]);
});

describe("an import into an existing project", () => {
  it("adds what is missing with its history, counts the rest, and keeps the destination's name and local records", async () => {
    const from = source(), to = installation("Local"); to.project(PROJECT, "Local name");
    const local = to.content(IMPORTER, T1, "local-thread").thread({ projectId: PROJECT, title: "Local", body: "Stays" });
    const first = await to.run(await from.exported(), { projectId: PROJECT });
    expect(first).toEqual({ added: { threads: 1, replies: 1, tasks: 1, memories: 1, relations: 1, attachments: 1, importSources: 0 },
      present: { threads: 0, replies: 0, tasks: 0, memories: 0, relations: 0, attachments: 0, importSources: 0 } });
    expect(to.store.getKnowledgeProject(PROJECT)).toMatchObject({ name: "Local name", status: "active", revision: 2, createdAt: T0, updatedAt: T2 });

    // The source goes on; its next bundle carries the old records too.
    from.content(WRITER, T1, "thread-2").thread({ projectId: PROJECT, title: "Next", body: "More" }); from.attach("thread-2", "two");
    const second = await from.exported(), history = to.rows("knowledge_history").length;
    expect(await to.run(second, { projectId: PROJECT })).toEqual({ added: { threads: 1, replies: 0, tasks: 0, memories: 0, relations: 0, attachments: 1, importSources: 0 },
      present: { threads: 1, replies: 1, tasks: 1, memories: 1, relations: 1, attachments: 1, importSources: 0 } });
    expect(to.store.getKnowledgeProject(PROJECT)).toMatchObject({ name: "Local name", revision: 3 });
    // The added thread's one event, then the import's own entry with the project as it was and the number of rows it brought.
    const added = to.rows("knowledge_history").slice(history);
    expect(added.map(row => [row.record_kind, row.record_id, row.operation, row.principal_id, row.authentication_method, row.revision, row.created_at])).toEqual([
      ["thread", "thread-2", "created", "writer", "agent_token", 1, T1], ["project", PROJECT, "updated", "importer", "agent_token", 3, T2]]);
    expect(JSON.parse(String(added[1]!.previous_json))).toEqual({ id: PROJECT, name: "Local name", status: "active", revision: 2, createdAt: T0, updatedAt: T2, import: { historyRows: 1 } });

    // Nothing left to add: nothing is written.
    const before = to.everything();
    expect((await to.run(second, { projectId: PROJECT })).added).toMatchObject({ threads: 0, attachments: 0 });
    expect(to.everything()).toEqual(before);
    expect(to.store.listThreads(PROJECT, 25, 0).items.map((thread: KnowledgeThread) => thread.id).sort()).toEqual([local.id, "thread-1", "thread-2"].sort());
    // The merged project is itself a valid export.
    const third = installation("Third"); await third.run(await to.exported(), null);
    expect(third.rows("knowledge_threads")).toHaveLength(3);
  });

  it("refuses the whole bundle for one record with other content, in another project, repeated or under another ID", async () => {
    const from = source(), directory = await from.exported(), to = installation("Target");
    await to.run(directory, null);
    to.project("elsewhere"); to.content(WRITER, T0, "taken").thread({ projectId: "elsewhere", title: "Taken", body: "Elsewhere" });
    // Each bundle also brings a new thread, which must not stay either.
    const fresh = (snapshot: Record<string, Row[]>, counts: Record<string, number>, change: Row = {}) => { snapshot.threads!.push({ ...snapshot.threads![0], id: "fresh", ...change }); counts.threads! += 1; };
    const changed = async (change: (snapshot: Record<string, Row[]>, counts: Record<string, number>) => void) => {
      const copy = await from.exported(); rewrite(copy, (snapshot, counts) => { fresh(snapshot, counts); change(snapshot, counts); }); return copy;
    };
    const destination = { projectId: PROJECT };
    for (const change of [
      (snapshot: Record<string, Row[]>) => { snapshot.threads![0]!.body = "Other"; },
      (snapshot: Record<string, Row[]>) => { snapshot.tasks![0]!.updated_at = T1; },
      (snapshot: Record<string, Row[]>) => { snapshot.attachments![0]!.filename = "other.txt"; },
      (snapshot: Record<string, Row[]>) => { snapshot.threads!.at(-1)!.id = "taken"; },
      (snapshot: Record<string, Row[]>) => { snapshot.threads!.at(-1)!.id = "thread-1"; },
      (snapshot: Record<string, Row[]>) => { snapshot.relations![0]!.id = "relation-2"; snapshot.history = snapshot.history!.map(row => row.record_kind === "relation" ? { ...row, record_id: "relation-2" } : row); },
    ]) await refusedWithoutTrace(to, await changed(change), destination, "bundle_record_conflict");
    // A record of another project also stops a new project of its own.
    const taken = installation("Taken"); taken.project("elsewhere"); taken.content(WRITER, T0, "thread-1").thread({ projectId: "elsewhere", title: "Taken", body: "Elsewhere" });
    await refusedWithoutTrace(taken, directory, null, "bundle_record_conflict");
    // The same bundles import where nothing stands in the way.
    expect((await to.run(await changed(() => undefined), destination)).added.threads).toBe(1);
  });

  it("refuses another project's bundle, an archived or missing destination, a name taken by a registration, and a spent revision", async () => {
    const from = source(), directory = await from.exported(), to = installation("Target"); to.project("other");
    await refusedWithoutTrace(to, directory, { projectId: "other" }, "bundle_project_mismatch");
    await expect(to.run(directory, { projectId: PROJECT })).rejects.toMatchObject({ code: "not_found" });
    to.project(PROJECT);
    await refusedWithoutTrace(to, directory, null, "project_exists");
    to.database.prepare("UPDATE knowledge_projects SET status='archived' WHERE id=?").run(PROJECT);
    await refusedWithoutTrace(to, directory, { projectId: PROJECT }, "project_archived");
    to.database.prepare("UPDATE knowledge_projects SET status='active', revision=? WHERE id=?").run(Number.MAX_SAFE_INTEGER, PROJECT);
    await refusedWithoutTrace(to, directory, { projectId: PROJECT }, "revision_exhausted");
  });

  it("counts the destination's attachments against the installation's limits", async () => {
    const from = source(), to = installation("Target"); to.project(PROJECT);
    to.content(WRITER, T0, "local").thread({ projectId: PROJECT, title: "Local", body: "Files" }); to.attach("local", "local");
    const directory = await from.exported(), before = to.everything(), limits = { ...DEFAULT_ATTACHMENT_LIMITS, projectFiles: 1 };
    await expect(to.run(directory, { projectId: PROJECT }, limits)).rejects.toMatchObject({ code: "limit_exceeded" });
    expect(to.everything()).toEqual(before);
    expect(to.objectCount()).toBe(1);
  });

  it("decides on the destination as it is in the transaction, whatever the earlier check saw", async () => {
    const from = source(), to = installation("Target"); to.project(PROJECT);
    const destination = { projectId: PROJECT }, scope = { destination, limits: DEFAULT_ATTACHMENT_LIMITS, author: IMPORTER, at: T2 };
    const { snapshot } = await prepareProjectImport(to.store, await from.exported(), to.objects, destination);
    to.content(WRITER, T1, "thread-1").thread({ projectId: PROJECT, title: "Raced", body: "Local" });
    const before = to.everything();
    expect(() => to.store.importKnowledgeProject(snapshot, scope)).toThrowError(expect.objectContaining({ reason: "bundle_record_conflict" }));
    expect(to.everything()).toEqual(before);
  });
});

describe("what a bundle's columns may name", () => {
  /** One Hub source of the bundle's task, as a Hub import records it. */
  const imported = (change: Row = {}): Row => ({ id: "source-1", project_id: PROJECT, source_id: "hub", source_repository: "/hub", source_commit: "a".repeat(40), source_path: "tasks/one.json", legacy_id: null,
    source_sha256: "b".repeat(64), mapping_version: 2, target_kind: "task", target_id: "task-1", target_revision: 1, original_payload_json: null, created_at: T0, ...change });
  type Change = (snapshot: Record<string, Row[]>, counts: Record<string, number>) => void;
  const withSource = (change: Row): Change => (snapshot, counts) => { snapshot.importSources = [imported(change)]; counts.importSources = 1; };
  const history = (project: string): Change => (snapshot, counts) => { snapshot.history!.push({ ...snapshot.history![0], ordinal: snapshot.history!.length + 1, project_id: project }); counts.history! += 1; };
  const reid = (snapshot: Record<string, Row[]>, id: string) => {
    snapshot.memories![0]!.id = id; for (const row of snapshot.history!) if (row.record_id === "memory-1") row.record_id = id;
  };
  const refused: ReadonlyArray<readonly [string, Change]> = [
    ["history of another project here", history("elsewhere")],
    ["history of a project nobody has", history("nope")],
    ["a Hub source of another project's task", withSource({ target_id: "elsewhere-task" })],
    ["a Hub source of a reply that is a thread", withSource({ target_kind: "historical_comment", target_id: "thread-1" })],
    ["an unpaired surrogate in a title", snapshot => { snapshot.threads![0]!.title = "\ud800"; }],
    ["an unpaired surrogate in an ID", snapshot => reid(snapshot, "memory-\udc00")],
    ["two IDs that SQLite would store as one", (snapshot, counts) => {
      snapshot.threads!.push({ ...snapshot.threads![0], id: "\ud800" }, { ...snapshot.threads![0], id: "\ud801" }); counts.threads! += 2;
    }],
    ["an unpaired surrogate itself inside a JSON column", snapshot => { snapshot.memories![0]!.tags_json = '["\ud800"]'; }],
    ...["constructor", "toString", "__proto__", "import_metadata", null].map(kind => [`a Hub source of the kind ${kind}, which names no record`, withSource({ target_kind: kind })] as const),
  ];

  it("refuses every reference out of the project and every text SQLite would change, before anything is written", async () => {
    const from = source(), fresh = installation("Fresh"), existing = installation("Existing"); existing.project(PROJECT);
    for (const to of [fresh, existing]) {
      to.project("elsewhere"); to.content(WRITER, T0, "elsewhere-task").run("create_task", { projectId: "elsewhere", title: "Other", description: "Other" });
    }
    for (const [name, change] of refused) {
      const directory = await from.exported(); rewrite(directory, change);
      for (const [to, destination] of [[fresh, null], [existing, { projectId: PROJECT }]] as const) {
        const before = to.everything();
        await expect(prepareProjectImport(to.store, directory, to.objects, destination), name).rejects.toMatchObject({ code: "invalid_request" });
        expect(to.everything(), name).toEqual(before);
        expect(to.objectCount(), name).toBe(0);
      }
    }
    // A pair of surrogates is a character, and a Hub source of the bundle's own record is imported.
    const directory = await from.exported();
    rewrite(directory, (snapshot, counts) => { withSource({})(snapshot, counts); snapshot.threads![0]!.title = "\ud83d\ude00"; snapshot.memories![0]!.tags_json = '["\\ud83d\\ude00"]'; });
    expect((await fresh.run(directory, null)).added.importSources).toBe(1);
    expect(fresh.rows("knowledge_threads").map(row => row.title)).toEqual(["\ud83d\ude00"]);
    expect((await fresh.run(directory, { projectId: PROJECT })).added).toMatchObject({ threads: 0, memories: 0, importSources: 0 });
  });

  it("checks the project of every history row again in the transaction", async () => {
    const from = source(), directory = await from.exported();
    for (const destination of [null, { projectId: PROJECT }]) for (const project of ["elsewhere", "nope"]) {
      const to = installation("Target"); to.project("elsewhere"); if (destination) to.project(PROJECT);
      const { snapshot } = await prepareProjectImport(to.store, directory, to.objects, destination), before = to.everything();
      snapshot.history.push({ ...snapshot.history[0]!, project_id: project });
      expect(() => to.store.importKnowledgeProject(snapshot, { destination, limits: DEFAULT_ATTACHMENT_LIMITS, author: IMPORTER, at: T2 })).toThrowError(expect.objectContaining({ code: "invalid_request" }));
      expect(to.everything()).toEqual(before);
    }
  });
});

describe("imported history is attribution", () => {
  it("writes to the project's record tables and the audit alone: no principal, credential, grant, registration, session, claim, schedule or key", async () => {
    const from = source(), directory = await from.exported(), to = installation("Target"), before = to.everything();
    await to.run(directory, null);
    const after = to.everything(), written = to.tables.filter(table => JSON.stringify(after[table]) !== JSON.stringify(before[table]) && !table.includes("_fts"));
    expect(written).toEqual(["controller_audit_events", "knowledge_attachments", "knowledge_history", "knowledge_memories", "knowledge_projects", "knowledge_relations", "knowledge_replies", "knowledge_tasks", "knowledge_threads",
      // The fence's epoch: a new project row moves it, as every project creation does.
      "security_checkpoint"]);
    // The tables that would carry authority exist and are part of the comparison.
    expect(to.tables).toEqual(expect.arrayContaining(["account_grants", "remote_principals", "projects", "operation_idempotency", "knowledge_idempotency"]));
    expect(after.controller_audit_events!.slice(before.controller_audit_events!.length).map(row => [row.event_type, row.actor, JSON.parse(String(row.details_json))]))
      .toEqual([["project.created", "importer", { projectId: PROJECT, revision: 1, status: "active", registration: null, imported: true }]]);
    // An import into the existing project writes no audit row, as other Knowledge writes.
    from.content(WRITER, T1).thread({ projectId: PROJECT, title: "Next", body: "More" });
    await to.run(await from.exported(), { projectId: PROJECT });
    expect(to.rows("controller_audit_events")).toEqual(after.controller_audit_events);
  });

  it("never reads an imported approval as the owner's, by any author and through a second transfer, until it is approved here", async () => {
    const consent = (i: Installation) => {
      const task = i.store.getTask(PROJECT, "task-1")!, revision = i.store.getMemory(PROJECT, "memory-1")!.revision;
      const recorded = taskCurrentStateSchema.parse({ changeNote: "Recorded.", outcome: { known: false }, blockers: { known: false }, nextStep: { known: false },
        ownerDecision: { state: "recorded", decisionRef: { id: "memory-1", revision } },
        delivery: { merge: { known: false }, ci: { known: false }, review: { known: false }, evidence: { known: false }, deploy: { known: false } },
        formatVersion: 1, taskRevision: 1, statusAtWrite: "open", writtenAt: T2, writtenBy: { principalId: "writer", authenticationMethod: "agent_token" } });
      const { ownerConsent, findings } = assessTaskState(task, recorded, i.store.taskStateFacts(PROJECT, task, recorded));
      return findings.some(finding => finding.code === "consent_approval_imported") ? `imported: ${ownerConsent}` : ownerConsent;
    };
    const approve = (i: Installation, at: string) => i.content(OWNER, at).run("approve_memory", { projectId: PROJECT, memoryId: "memory-1", expectedRevision: i.store.getMemory(PROJECT, "memory-1")!.revision });
    const from = source(); approve(from, T1);
    expect(consent(from)).toBe("approved");
    const bundle = await from.exported();
    const created = installation("Created"); await created.run(bundle, null);
    const merged = installation("Merged"); merged.project(PROJECT); await merged.run(bundle, { projectId: PROJECT });
    const again = installation("Again"); await again.run(await created.exported(), null);
    for (const [name, i] of [["created", created], ["merged", merged], ["again", again]] as const) {
      expect(i.store.getMemory(PROJECT, "memory-1")!.approval, name).toMatchObject({ principalId: "installation" });
      expect(consent(i), name).toBe("imported: approved_method_not_accepted");
    }
    // Local work after the import does not age into it, and a later import does not touch a local approval.
    approve(merged, T2);
    expect(consent(merged)).toBe("approved");
    from.content(WRITER, T1).thread({ projectId: PROJECT, title: "Next", body: "More" });
    const next = await from.exported();
    rewrite(next, (snapshot, counts) => { snapshot.memories = []; counts.memories = 0; snapshot.history = snapshot.history!.filter(row => row.record_kind !== "memory"); counts.history = snapshot.history.length;
      (snapshot as unknown as { requiredPrincipals: string[] }).requiredPrincipals = ["writer"]; });
    await merged.run(next, { projectId: PROJECT });
    expect(consent(merged)).toBe("approved");
    // Only a number is a count: SQLite orders any text after every number.
    merged.database.prepare("UPDATE knowledge_history SET previous_json=? WHERE id=(SELECT max(id) FROM knowledge_history WHERE record_kind='project')").run(JSON.stringify({ import: { historyRows: "0" } }));
    expect(consent(merged)).toBe("approved");
  });
});
