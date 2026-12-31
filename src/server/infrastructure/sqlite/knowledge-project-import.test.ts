// test-tier: heavy (many migrated SQLite stores)
import { createHash } from "node:crypto";
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { acquireControllerLock } from "@/server/controller-lock";
import { assessTaskState, calculateHubImportPlanHash, DEFAULT_ATTACHMENT_LIMITS, executeLocalHubImport, exportKnowledgeProject, MAX_TRANSFER_DATA_BYTES, prepareProjectImport, type HubImportMapping, type HubImportPlan, type KnowledgeTask, type KnowledgeThread } from "@/server/modules/knowledge";
import { taskCurrentStateSchema } from "@/shared/contracts/knowledge-task-state";
import { ownedFixtureDatabase, unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { createAttachment } from "./fixtures/attachment-content-fixture";
import { rowOrder } from "./fixtures/exact-rows";
import { knowledgeContent, type ContentAuthor } from "./fixtures/knowledge-content-fixture";
import { hubImportRecordId } from "./hub-import-ownership";
import { initializeSchema } from "./migrations";
import { OwnedSqliteDatabase } from "./owned-database";
import { ProjectTransferQueries } from "./project-transfer-queries";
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

/** `schema` opens the store at an explicit lower target. */
function installation(name: string, schema?: number) {
  const root = mkdtempSync(join(tmpdir(), "knowledge-import-")); roots.push(root);
  const path = join(root, "state.sqlite3"), store = new SqliteStateStore(path, schema === undefined ? undefined : new OwnedSqliteDatabase(path, true, schema, { ordinary: true })); stores.push(store);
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
const rewrite = (directory: string, change: (snapshot: Record<string, Row[]>, counts: Record<string, number>, manifest: Row) => void) => {
  const data = join(directory, "project.json"), file = join(directory, "manifest.json");
  const snapshot = JSON.parse(readFileSync(data, "utf8")), manifest = JSON.parse(readFileSync(file, "utf8"));
  change(snapshot, manifest.counts, manifest);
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

/** The steps 50 to 63 ran only inside the upgrade from 49 to 64, so no released installation exported at one. The manifest is rewritten; its content stays valid. */
describe("the source schema a bundle names", () => {
  const OPERATOR: ContentAuthor = { principalId: "operator", authenticationMethod: "local_socket" };
  const unreleased = "Knowledge exports from source schemas 50 to 63 are not supported.", unknown = "Unsupported knowledge export version.";
  const naming = (directory: string, schemaVersion: number, formatVersion?: number) => rewrite(directory, (_snapshot, _counts, manifest) => {
    manifest.schemaVersion = schemaVersion; if (formatVersion !== undefined) manifest.formatVersion = formatVersion;
  });
  const formatOf = (directory: string) => (JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as { formatVersion: number }).formatVersion;
  /** One bundle of each format, neither with an import origin. */
  async function bundles() {
    const from = source(), one = await from.exported();
    from.content(OPERATOR, T0, "operator-thread").thread({ projectId: PROJECT, title: "From the socket", body: "Local write." });
    const two = await from.exported();
    expect([formatOf(one), formatOf(two)]).toEqual([1, 2]);
    return { one, two };
  }

  it("refuses 50 to 63 in both formats and for both imports without a trace, after the checks that were there before", async () => {
    const { one, two } = await bundles(), fresh = installation("Fresh"), existing = installation("Existing"); existing.project(PROJECT);
    const refused = async (directory: string, message: string, name: string) => {
      for (const [to, destination] of [[fresh, null], [existing, { projectId: PROJECT }]] as const) {
        const before = to.everything(), schema = vi.spyOn(to.store, "schemaVersion");
        try {
          await expect(to.run(directory, destination), name).rejects.toMatchObject({ code: "invalid_request", reason: "bundle_unsupported", message });
          expect(schema.mock.calls.length, name).toBeLessThanOrEqual(1);
        } finally { schema.mockRestore(); }
        expect(to.everything(), name).toEqual(before);
        expect(to.objectCount(), name).toBe(0);
      }
    };
    for (const schemaVersion of [50, 55, 56, 63]) { naming(one, schemaVersion); await refused(one, unreleased, `format 1 naming ${schemaVersion}`); }
    for (const schemaVersion of [56, 63]) { naming(two, schemaVersion); await refused(two, unreleased, `format 2 naming ${schemaVersion}`); }
    // The older refusals keep their place: the format's floor, an unknown format and a newer schema.
    for (const schemaVersion of [49, 50, 55]) { naming(two, schemaVersion); await refused(two, "Knowledge export format 2 requires source schema 56 or later.", `format 2 naming ${schemaVersion}`); }
    naming(two, 63, 3); await refused(two, unknown, "format 3 naming 63");
    naming(two, fresh.store.schemaVersion() + 1, 2); await refused(two, unknown, "format 2 naming a newer schema");
    // The manifest alone decides: the data is not read.
    naming(one, 63); rmSync(join(one, "project.json")); await refused(one, unreleased, "no data");
  });

  it("imports what a release can name, in both imports: format 1 from 1, 28, 49 and 64, format 2 from 64", async () => {
    const { one, two } = await bundles();
    for (const [directory, schemaVersion, threads] of [[one, 1, 1], [one, 28, 1], [one, 49, 1], [one, 64, 1], [two, 64, 2]] as const) {
      naming(directory, schemaVersion);
      const to = installation("Target"), name = `format ${formatOf(directory)} naming ${schemaVersion}`;
      expect((await to.run(directory, null)).added, name).toMatchObject({ threads, memories: 1, attachments: 1 });
      expect((await to.run(directory, { projectId: PROJECT })).present, name).toMatchObject({ threads, memories: 1, attachments: 1 });
    }
  });
});

/**
 * A project whose ID was repaired: its Hub records keep IDs derived from the
 * former ID, and an import origin (step 64) names that ID per source. The rows
 * are synthetic, as a repair or an earlier transfer would leave them.
 */
describe("import origins", () => {
  const FORMER = "former project\0\u00e9", SOURCE = "hub\0one", EMPTY = "\u00e9".repeat(160), PATH = "tasks/one.json";
  type Origin = { project_id: string; source_id: string; derivation_project_id: string };
  const origin = (source_id = SOURCE, derivation_project_id = FORMER): Origin => ({ project_id: PROJECT, source_id, derivation_project_id });
  const derived = (path: string, kind: string, source = SOURCE, project = FORMER) => createHash("sha256").update(`${project}\0${source}\0${path}\0${kind}`).digest("hex").slice(0, 32);
  const insert = (i: Installation, table: string, row: Row) => {
    i.database.prepare(`INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
  };
  const store = (i: Installation, ...origins: Origin[]) => { for (const row of origins) insert(i, "knowledge_import_origins", row); };
  const sourceRow = (change: Row = {}): Row => ({ id: derived(PATH, "source"), project_id: PROJECT, source_id: SOURCE, source_repository: "/hub", source_commit: "a".repeat(40), source_path: PATH, legacy_id: "one",
    source_sha256: "b".repeat(64), mapping_version: 2, target_kind: "task", target_id: derived(PATH, "task"), target_revision: 1, original_payload_json: JSON.stringify({ title: "Old topic" }), created_at: T0, ...change });
  /** The records of `source()` and one imported task with its discussion, plus a source whose import left no record. */
  function repaired() {
    const i = source(), task = derived(PATH, "task"), thread = derived(PATH, "thread"), note = `${PATH}#notes/1`, reply = derived(note, "reply");
    i.content(WRITER, T0, task).run("create_task", { projectId: PROJECT, title: "Old topic", description: "Imported" });
    i.content(WRITER, T0, thread).thread({ projectId: PROJECT, title: "Imported discussion: one", body: `Historical comments imported from ${PATH}` });
    i.content(WRITER, T0, reply).run("create_reply", { projectId: PROJECT, threadId: thread, body: "Old note" });
    insert(i, "knowledge_relations", { id: derived(PATH, "task-thread"), project_id: PROJECT, type: "derived_from", source_kind: "task", source_id: task, target_kind: "thread", target_id: thread, revision: 1, created_by: "writer", created_at: T0 });
    insert(i, "knowledge_import_sources", sourceRow());
    insert(i, "knowledge_import_sources", sourceRow({ id: derived(note, "source"), source_path: note, legacy_id: "one:note:1", target_kind: "historical_comment", target_id: reply,
      original_payload_json: JSON.stringify({ text: "Old note", author: "Ada", date: "2026-01-02" }) }));
    // A record that its origin does not verify travels as it is.
    insert(i, "knowledge_import_sources", sourceRow({ id: "unproven", source_path: "tasks/two.json", legacy_id: null, target_id: "task-1", original_payload_json: null }));
    store(i, origin(), origin(EMPTY));
    return i;
  }
  const manifestOf = (directory: string) => JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8")) as { formatVersion: number; schemaVersion: number; counts: Record<string, number> };
  const dataOf = (directory: string) => JSON.parse(readFileSync(join(directory, "project.json"), "utf8")) as Record<string, Row[]>;
  /** What an installation without origins would have exported. */
  const withoutOrigins = (directory: string) => { rewrite(directory, (snapshot, counts, manifest) => { delete snapshot.importOrigins; delete counts.importOrigins; manifest.formatVersion = 1; }); return directory; };
  const withoutSources = (directory: string) => { rewrite(directory, (snapshot, counts) => { snapshot.importSources = []; counts.importSources = 0; }); return directory; };
  const destination = { projectId: PROJECT };

  it("round-trips origins as metadata in format 2: IDs, authors, attachments and readings stay, and nothing gains authority", async () => {
    const from = repaired(), directory = await from.exported(), manifest = manifestOf(directory);
    expect(manifest.formatVersion).toBe(2);
    expect(manifest.schemaVersion).toBeGreaterThanOrEqual(64);
    expect(manifest.counts).toMatchObject({ importSources: 3, importOrigins: 2 });
    expect(dataOf(directory).importOrigins).toEqual([origin(), origin(EMPTY)]);

    const to = installation("Target"), before = to.everything();
    const result = await to.run(directory, null);
    // The public record counts have no origins.
    expect(result.added).toEqual({ threads: 2, replies: 2, tasks: 2, memories: 1, relations: 2, attachments: 1, importSources: 3 });
    for (const table of ["knowledge_threads", "knowledge_replies", "knowledge_tasks", "knowledge_relations", "knowledge_attachments", "knowledge_import_sources", "knowledge_import_origins"]) {
      const sorted = (rows: Row[]) => rows.map(row => JSON.stringify(row)).sort();
      expect(sorted(to.rows(table)), table).toEqual(sorted(from.rows(table)));
    }
    expect(to.objectCount()).toBe(1);
    expect(to.store.listThreads(PROJECT, 25, 0)).toEqual(from.store.listThreads(PROJECT, 25, 0));
    expect(to.store.listReplies(PROJECT, derived(PATH, "thread"), 25, 0)).toEqual(from.store.listReplies(PROJECT, derived(PATH, "thread"), 25, 0));
    for (const table of ["account_grants", "knowledge_project_grants", "remote_principals", "projects", "remote_project_identities", "knowledge_import_batches", "knowledge_import_staging"]) expect(to.rows(table), table).toEqual(before[table]);

    // The same content again is present and writes nothing; a second transfer carries the same origins.
    const after = to.everything(), again = await to.run(directory, destination);
    expect(again.added).toMatchObject({ threads: 0, importSources: 0 });
    expect(again.present).toMatchObject({ threads: 2, importSources: 3 });
    expect(to.everything()).toEqual(after);
    expect(dataOf(await to.exported()).importOrigins).toEqual([origin(), origin(EMPTY)]);
  });

  it("keeps white space, U+FEFF and U+0000 of the historical IDs exactly as a release stored them", async () => {
    const ids = [" ", "  ", "\t\n", "\0", "\ufeff", " hub", "hub ", "hub", "\ufeffhub", "hub\ufeff", "hub\0", "\u00a0hub"];
    for (const former of [" ", "\ufeffportable", "portable\0", "portable\n"]) {
      const from = source();
      ids.forEach((source_id, index) => {
        insert(from, "knowledge_import_sources", sourceRow({ id: derived(PATH, "source", source_id, former), source_id, legacy_id: `legacy-${index}`, target_id: "task-1" }));
        store(from, origin(source_id, former));
      });
      const bytes = (i: Installation) => i.database.prepare(`SELECT hex(CAST(source_id AS BLOB)) AS source, hex(CAST(derivation_project_id AS BLOB)) AS former FROM knowledge_import_origins ORDER BY source_id`).all();
      const to = installation("Target"), name = JSON.stringify(former), directory = await from.exported();
      expect((await to.run(directory, null)).added.importSources, name).toBe(ids.length);
      expect(bytes(to), name).toEqual(bytes(from));
      expect(new Set(bytes(to).map(row => (row as { source: string }).source)).size, name).toBe(ids.length);
      const stored = (i: Installation) => i.rows("knowledge_import_sources").map(row => [row.id, row.source_id]).sort();
      expect(stored(to), name).toEqual(stored(from));
      const after = to.everything();
      await to.run(directory, destination);
      expect(to.everything(), name).toEqual(after);
    }
    // IDs that differ only in white space are different IDs, in a conflict as well.
    const to = installation("Target"); to.project(PROJECT); store(to, origin(SOURCE, `${FORMER} `));
    await refusedWithoutTrace(to, await repaired().exported(), destination, "bundle_record_conflict");
  });

  it("leaves the export of a project without origins in format 1, whatever another project holds", async () => {
    const from = source(); from.project("elsewhere"); store(from, { ...origin(), project_id: "elsewhere" });
    const directory = await from.exported(), manifest = manifestOf(directory);
    expect(manifest.formatVersion).toBe(1);
    expect(Object.keys(manifest.counts).sort()).toEqual(["attachments", "history", "importSources", "memories", "relations", "replies", "tasks", "threads"]);
    expect(dataOf(directory)).not.toHaveProperty("importOrigins");
  });

  it("refuses malformed, repeated, inconsistent, miscounted and mislabelled origins before anything is written", async () => {
    const from = repaired(), fresh = installation("Fresh"), existing = installation("Existing"); existing.project(PROJECT);
    type Change = (snapshot: Record<string, Row[]>, counts: Record<string, number>, manifest: Row) => void;
    const invalid = "Knowledge project snapshot is invalid.", badManifest = "Invalid knowledge export manifest.", mismatch = "Knowledge export count mismatch: importOrigins";
    const first = (change: Row): Change => snapshot => { snapshot.importOrigins![0] = { ...snapshot.importOrigins![0], ...change }; };
    const refused: ReadonlyArray<readonly [string, string, Change]> = [
      ["format 1 with the count", badManifest, (_snapshot, _counts, manifest) => { manifest.formatVersion = 1; }],
      ["format 1 with the list alone", invalid, (_snapshot, counts, manifest) => { manifest.formatVersion = 1; delete counts.importOrigins; }],
      ["a source schema before the origins", "Knowledge import origins require source schema 64 or later.", (_snapshot, _counts, manifest) => { manifest.schemaVersion = 63; }],
      ["no count", mismatch, (_snapshot, counts) => { delete counts.importOrigins; }],
      ["a wrong count", mismatch, (_snapshot, counts) => { counts.importOrigins = 1; }],
      ["a count without the list", mismatch, snapshot => { delete snapshot.importOrigins; }],
      ["a count of none", badManifest, (snapshot, counts) => { snapshot.importOrigins = []; counts.importOrigins = 0; }],
      ["an empty list", mismatch, (snapshot, counts) => { snapshot.importOrigins = []; delete counts.importOrigins; }],
      ["no list at all", invalid, snapshot => { (snapshot as Record<string, unknown>).importOrigins = null; }],
      ["a further key", invalid, first({ batch_id: "batch" })],
      ["a missing key", invalid, snapshot => { delete snapshot.importOrigins![0]!.derivation_project_id; }],
      ["another project", "Knowledge export import origins name another project.", first({ project_id: "elsewhere" })],
      ["an empty source", invalid, first({ source_id: "" })],
      ["a source over 160 units", invalid, first({ source_id: "x".repeat(161) })],
      ["an unpaired surrogate", invalid, first({ source_id: "\ud800" })],
      ["a former ID inside the grammar", invalid, first({ derivation_project_id: "conforming" })],
      ["an empty former ID", invalid, first({ derivation_project_id: "" })],
      ["a former ID over 160 units", invalid, first({ derivation_project_id: "\u00e9".repeat(161) })],
      ["a repeated source", "Knowledge export import origins repeat a source.", first({ source_id: EMPTY })],
      ["a second former ID", "Knowledge export import origins name more than one former project ID.", first({ derivation_project_id: "former project\0e" })],
    ];
    for (const [name, message, change] of refused) {
      const directory = await from.exported(); rewrite(directory, change);
      for (const [to, target] of [[fresh, null], [existing, destination]] as const) {
        const before = to.everything();
        await expect(prepareProjectImport(to.store, directory, to.objects, target), name).rejects.toMatchObject({ code: "invalid_request", message });
        expect(to.everything(), name).toEqual(before);
        expect(to.objectCount(), name).toBe(0);
      }
    }
    expect((await existing.run(await from.exported(), destination)).added.importSources).toBe(3);
  });

  it("refuses contradictory origins in either direction, also where neither side holds a record or a batch of the source", async () => {
    const from = repaired(), full = await from.exported(), originsOnly = withoutSources(await from.exported());
    const target = (...origins: Origin[]) => { const i = installation("Target"); i.project(PROJECT); store(i, ...origins); return i; };
    // Another former ID, for the same source and for one the bundle does not name.
    for (const directory of [full, originsOnly]) for (const source_id of [SOURCE, "unrelated"]) {
      await refusedWithoutTrace(target(origin(source_id, "other former")), directory, destination, "bundle_record_conflict");
    }
    // Records for a source whose stored origin the bundle does not carry.
    const plain = withoutOrigins(await from.exported());
    await refusedWithoutTrace(target(origin()), plain, destination, "bundle_record_conflict");
    // The stored origin is of exactly one source: a prefix up to U+0000 is another one.
    const other = target(origin("hub"));
    expect((await other.run(plain, destination)).added.importSources).toBe(3);
    expect(other.rows("knowledge_import_origins")).toEqual([origin("hub")]);
    // The same origin admits the records, and a bundle that names no record of the source leaves the origin alone.
    const same = target(origin());
    expect((await same.run(full, destination)).added.importSources).toBe(3);
    expect(same.rows("knowledge_import_origins")).toEqual([origin(), origin(EMPTY)]);
    const untouched = target(origin());
    await untouched.run(withoutSources(withoutOrigins(await from.exported())), destination);
    expect(untouched.rows("knowledge_import_origins")).toEqual([origin()]);
    // Records the project already holds are present, also in a bundle from before the origins.
    expect((await same.run(plain, destination)).present.importSources).toBe(3);
  });

  it("never gives a record the project already holds an origin it did not have", async () => {
    const from = repaired(), to = installation("Target");
    await to.run(withoutOrigins(await from.exported()), null);
    expect(to.rows("knowledge_import_origins")).toEqual([]);
    // Neither with the same records in the bundle nor with the origins alone.
    await refusedWithoutTrace(to, await from.exported(), destination, "bundle_record_conflict");
    await refusedWithoutTrace(to, withoutSources(await from.exported()), destination, "bundle_record_conflict");
  });

  it("adds origins alone as a change of the project, and leaves a local batch without records as it is", async () => {
    const from = repaired(), to = installation("Target");
    await to.run(withoutSources(withoutOrigins(await from.exported())), null);
    insert(to, "knowledge_import_batches", { id: "batch", plan_id: "plan", plan_hash: "hash", source_id: SOURCE, source_repository: "/hub", source_commit: "a".repeat(40), target_project_id: PROJECT, target_project_name: "Source",
      expected_target_revision: 1, actor_principal_id: "writer", status: "staging", cursor: 0, total_items: 1, created_at: T0, updated_at: T0, published_at: null, error: null });
    const batches = to.rows("knowledge_import_batches"), revision = to.store.getKnowledgeProject(PROJECT)!.revision, directory = withoutSources(await from.exported());
    const { added } = await to.run(directory, destination);
    expect(Object.values(added).every(count => count === 0)).toBe(true);
    expect(to.rows("knowledge_import_origins")).toEqual([origin(), origin(EMPTY)]);
    expect(to.store.getKnowledgeProject(PROJECT)!.revision).toBe(revision + 1);
    expect(to.rows("knowledge_history").at(-1)).toMatchObject({ record_kind: "project", operation: "updated", principal_id: "importer", revision: revision + 1 });
    expect(to.rows("knowledge_import_batches")).toEqual(batches);
    const before = to.everything();
    await to.run(directory, destination);
    expect(to.everything()).toEqual(before);
  });

  it("refuses a record whose ID another project already derived through U+0000 in its source ID", async () => {
    const id = derived(PATH, "source", "c", "a\0b");
    expect(id).toBe(derived(PATH, "source", "b\0c", "a"));
    const from = source();
    insert(from, "knowledge_import_sources", sourceRow({ id, source_id: "c", target_id: "task-1" })); store(from, origin("c", "a\0b"));
    const to = installation("Target"); to.project("a");
    insert(to, "knowledge_import_sources", sourceRow({ id, project_id: "a", source_id: "b\0c", target_kind: null, target_id: null, target_revision: null }));
    await refusedWithoutTrace(to, await from.exported(), null, "bundle_record_conflict");
  });

  it("decides on the stored origins again in the transaction, and on the incoming ones too", async () => {
    const from = repaired(), directory = await from.exported(), scope = { destination, limits: DEFAULT_ATTACHMENT_LIMITS, author: IMPORTER, at: T2 };
    const to = installation("Target"); to.project(PROJECT);
    const { snapshot } = await prepareProjectImport(to.store, directory, to.objects, destination);
    store(to, origin("raced", "other former"));
    const before = to.everything();
    expect(() => to.store.importKnowledgeProject(snapshot, scope)).toThrowError(expect.objectContaining({ reason: "bundle_record_conflict" }));
    expect(to.everything()).toEqual(before);
    const clean = installation("Clean"); clean.project(PROJECT);
    const untouched = clean.everything();
    for (const importOrigins of [[], [origin(), origin()], [origin(), origin(EMPTY, "other former")], [origin(SOURCE, "conforming")], [{ ...origin(), project_id: "elsewhere" }], [origin("\ud800")]]) {
      expect(() => clean.store.importKnowledgeProject({ ...snapshot, importOrigins }, scope)).toThrowError(expect.objectContaining({ code: "invalid_request" }));
      expect(clean.everything()).toEqual(untouched);
    }
  });

  /** Inserts `row` with the bytes of its `column` as text. */
  const insertBytes = (i: Installation, table: string, row: Row, column: string) => {
    const columns = Object.keys(row);
    i.database.prepare(`INSERT INTO ${table}(${columns.join(",")}) VALUES(${columns.map(name => name === column ? "CAST(? AS TEXT)" : "?").join(",")})`).run(...Object.values(row));
  };

  it("exports no origin, source ID or path of a source with an origin whose stored bytes do not read back", async () => {
    const bytes = Buffer.from([0x68, 0xff]), decoded = "h\ufffd";
    const badOrigin = source(); insertBytes(badOrigin, "knowledge_import_origins", { ...origin(), source_id: bytes }, "source_id");
    const badSource = source(); insertBytes(badSource, "knowledge_import_sources", sourceRow({ target_id: "task-1", source_id: bytes }), "source_id"); store(badSource, origin(decoded));
    // The record's ID is the hash of the path as it reads back, so the exported path would prove an origin that the stored one does not.
    const path = sourceRow({ id: derived(decoded, "source"), target_id: "task-1", source_path: bytes });
    const badPath = source(); insertBytes(badPath, "knowledge_import_sources", path, "source_path"); store(badPath, origin());
    for (const i of [badOrigin, badSource, badPath]) {
      const entries = readdirSync(i.root);
      await expect(i.exported()).rejects.toMatchObject({ code: "invalid_request" });
      expect(readdirSync(i.root)).toEqual(entries);
    }
    // No origin reads the path of another source, and U+FFFD itself is ordinary text.
    const other = source(); insertBytes(other, "knowledge_import_sources", path, "source_path"); store(other, origin("other"));
    expect(dataOf(await other.exported()).importSources).toHaveLength(1);
    const exact = source(); insert(exact, "knowledge_import_sources", sourceRow({ source_id: decoded, source_path: decoded, target_id: "task-1" })); store(exact, origin(decoded));
    expect(dataOf(await exact.exported()).importSources).toMatchObject([{ source_id: decoded, source_path: decoded }]);
  });

  it("checks every stored origin on an import that names none of them, past the first page of rows", async () => {
    const plain = withoutOrigins(await repaired().exported());
    const target = () => { const i = installation("Target"); i.project(PROJECT); store(i, ...Array.from({ length: 200 }, (_, index) => origin(`a${String(index).padStart(3, "0")}`))); return i; };
    const sound = target(), stored = sound.rows("knowledge_import_origins");
    expect((await sound.run(plain, destination)).added.importSources).toBe(3);
    expect(sound.rows("knowledge_import_origins")).toEqual(stored);
    expect(dataOf(await sound.exported()).importOrigins).toEqual(stored);
    const damage: Array<(i: Installation) => void> = [
      i => store(i, origin("z", "other former")), i => store(i, origin("")),
      i => insertBytes(i, "knowledge_import_origins", { ...origin(), source_id: Buffer.from([0x7a, 0xff]) }, "source_id"),
    ];
    for (const apply of damage) {
      const to = target(); apply(to);
      const before = to.everything();
      await expect(to.run(plain, destination)).rejects.toMatchObject({ code: "invalid_request" });
      expect(to.everything()).toEqual(before);
    }
    // An origin past the first page still refuses the records of its source.
    const held = target(); store(held, origin());
    await refusedWithoutTrace(held, plain, destination, "bundle_record_conflict");
  });

  it("counts the origins' bytes, U+0000 and structure included, before it reads one", () => {
    // A view gives the size without a large file. Its IDs are over 160 units, so reading one fails with another error.
    const rows = MAX_TRANSFER_DATA_BYTES / 1024 ** 2, database = unmanagedFixtureDatabase();
    try {
      initializeSchema(database, true);
      database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'Large','active',1,?,?)").run(PROJECT, T0, T0);
      database.exec("DROP TABLE knowledge_import_origins");
      // The values of a row are 8 bytes short of 1 MiB; only its structure takes the export over the limit.
      database.exec(`CREATE VIEW knowledge_import_origins AS WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i<${rows})
        SELECT '${PROJECT}' AS project_id, CAST(zeroblob(${1024 ** 2 - 8 - PROJECT.length - "former project".length}) AS TEXT) AS source_id, 'former project' AS derivation_project_id FROM n`);
      expect(() => new ProjectTransferQueries(database).snapshot(PROJECT)).toThrowError(expect.objectContaining({ code: "limit_exceeded" }));
    } finally { database.close(); }
  });

  it("transfers a project without origins at schema 63, refuses origins there, and never reads a damaged schema 64 as an older one", async () => {
    const from = repaired(), older = installation("Older", 63);
    expect(older.store.schemaVersion()).toBe(63);
    expect(older.tables).not.toContain("knowledge_import_origins");
    const directory = await from.exported();
    await refusedWithoutTrace(older, directory, null, "bundle_unsupported");
    const { snapshot } = await prepareProjectImport(installation("Reader").store, directory, older.objects, null), before = older.everything();
    expect(() => older.store.importKnowledgeProject(snapshot, { destination: null, limits: DEFAULT_ATTACHMENT_LIMITS, author: IMPORTER, at: T2 })).toThrowError(expect.objectContaining({ reason: "bundle_unsupported" }));
    expect(older.everything()).toEqual(before);
    const plain = withoutOrigins(directory);
    rewrite(plain, (_snapshot, _counts, manifest) => { manifest.schemaVersion = 63; });
    expect((await older.run(plain, null)).added.importSources).toBe(3);
    expect(manifestOf(await older.exported())).toMatchObject({ formatVersion: 1, schemaVersion: 63 });
    // Only a store past the unreleased schemas refuses them; this one still reads another of them.
    rewrite(plain, (_snapshot, _counts, manifest) => { manifest.schemaVersion = 56; });
    expect((await older.run(plain, destination)).present.importSources).toBe(3);

    const damaged = unmanagedFixtureDatabase();
    try {
      initializeSchema(damaged, true);
      damaged.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'Damaged','active',1,?,?)").run(PROJECT, T0, T0);
      expect(new ProjectTransferQueries(damaged).snapshot(PROJECT)).not.toHaveProperty("importOrigins");
      damaged.exec("DROP TABLE knowledge_import_origins");
      expect(() => new ProjectTransferQueries(damaged).snapshot(PROJECT)).toThrow("no such table");
    } finally { damaged.close(); }
  });
});

/**
 * A later Hub import completes a task that arrived with a transfer: its
 * `item_id` finds the task only through the transferred source row. Neither
 * source has an import origin.
 */
describe("a Hub completion of a transferred task", () => {
  const [A, B] = ["hub-a", "hub-b"], PATH = "docs/backlog/feature/one.json", PROOF = Buffer.from("proof");
  const mapping = (sourcePath: string, sourceKind: HubImportMapping["sourceKind"], targetKind: HubImportMapping["targetKind"], originalPayload: Row): HubImportMapping =>
    ({ sourcePath, sourceKind, targetKind, legacyId: String(originalPayload.id), disposition: "mapped", sourceSha256: "a".repeat(64), size: 10, mappedFields: [], sourceOnlyFields: [], originalPayload });
  function plan(sourceId: string, commit: string, mappings: HubImportMapping[]): HubImportPlan {
    const value: HubImportPlan = { formatVersion: 1, mappingVersion: 2, planId: "", planHash: "", source: { sourceId, repository: "/source", commit, backlogPath: "docs/backlog" },
      validator: { repository: "/validator", commit: "e".repeat(40), command: ["validate"], valid: true, diagnostics: [] },
      counts: { files: mappings.length, bytes: 0, tasks: 0, embeddedNotes: 0, done: 0, notes: 0, attachments: 0, documents: 0, configurations: 0, schemas: 0, derived: 0, unclassified: 0, mapped: mappings.length, sourceOnly: 0, skipped: 0, missing: 0, conflicts: 0, unresolvedRelations: 0 },
      mappings, missing: [], conflicts: [], unresolvedRelations: [], guarantees: { dataWritten: false, sourceReadFromCommit: true, importedRepositoryScriptsExecuted: false } };
    value.planHash = calculateHubImportPlanHash(value);
    value.planId = `hub:${sourceId}:${commit}:${value.planHash.slice(0, 16)}`;
    return value;
  }
  const verify = vi.fn((value: HubImportPlan) => value), read = vi.fn(() => PROOF);
  /** The production import into the stored project, as the CLI runs it. */
  function hub(i: Installation, value: HubImportPlan) {
    const { name, revision } = i.store.getKnowledgeProject(PROJECT)!, lock = acquireControllerLock(join(i.root, "state", "controller.lock"));
    try {
      return executeLocalHubImport(i.store, lock, { plan: value, targetProjectId: PROJECT, targetProjectName: name, expectedTargetRevision: revision, attachmentDirectory: i.objects }, () => T2, verify, read);
    } finally { lock.release(); }
  }
  /** Completes A's task "one", which the plan itself does not contain, and brings a note with a file. */
  const completion = () => plan(A, "2".repeat(40), [
    mapping("docs/backlog/done/one.json", "done", "task_completion", { id: "DONE-one", item_id: "one", title: "One", summary: "Shipped" }),
    mapping("docs/backlog/notes/N/note.json", "note", "memory", { id: "N", title: "Note", body: "Body" }),
    { ...mapping("docs/backlog/notes/N/proof.txt", "attachment", "attachment", {}), legacyId: null, originalPayload: undefined, sourceSha256: createHash("sha256").update(PROOF).digest("hex"), size: PROOF.byteLength },
  ]);
  const TASK_A = hubImportRecordId(PROJECT, A, PATH, "task"), TASK_B = hubImportRecordId(PROJECT, B, PATH, "task");
  const taskRow = (i: Installation, id: string) => i.rows("knowledge_tasks").find(row => row.id === id);

  /** A project into which both sources imported their task "one", transferred with `change` to its bundle; `target` is the task that A's source row then names. */
  async function transferred(target: string, change: Parameters<typeof rewrite>[1] = () => undefined) {
    const from = source(), to = installation("Target");
    for (const id of [A, B]) expect(hub(from, plan(id, "1".repeat(40), [mapping(PATH, "task", "task", { id: "one", title: `One of ${id}` })])).status).toBe("published");
    const directory = await from.exported();
    rewrite(directory, (snapshot, counts, manifest) => {
      // The operator's authorship selects format 2, not an origin.
      expect(manifest.formatVersion).toBe(2); expect(snapshot).not.toHaveProperty("importOrigins");
      change(snapshot, counts, manifest);
    });
    expect((await to.run(directory, null)).added).toMatchObject({ tasks: 3, importSources: 2 });
    // Both tasks and both source rows are here, with IDs their source and path derive and the current revision, and no origin or batch.
    const records = to.rows("knowledge_import_sources").map(row => [row.source_id, row.id, row.source_path, row.legacy_id, row.target_id, row.target_revision]);
    expect(records.sort()).toEqual([[A, hubImportRecordId(PROJECT, A, PATH, "source"), PATH, "one", target, 1], [B, hubImportRecordId(PROJECT, B, PATH, "source"), PATH, "one", TASK_B, 1]]);
    for (const [id, title] of [[TASK_A, `One of ${A}`], [TASK_B, `One of ${B}`]] as const) expect(taskRow(to, id)).toMatchObject({ project_id: PROJECT, title, status: "open", revision: 1 });
    for (const table of ["knowledge_import_origins", "knowledge_import_batches", "knowledge_import_staging"]) expect(to.rows(table), table).toEqual([]);
    verify.mockClear(); read.mockClear();
    return to;
  }

  it("is refused before any effect when the transferred source row names the task of another source", async () => {
    const to = await transferred(TASK_B, snapshot => { snapshot.importSources!.find(row => row.source_id === A)!.target_id = TASK_B; });
    const before = to.everything(), objects = to.objectCount();
    expect(() => hub(to, completion())).toThrowError(expect.objectContaining({ code: "revision_conflict", message: expect.stringMatching(/belongs to another project or import source/) }));
    expect(verify).not.toHaveBeenCalled(); expect(read).not.toHaveBeenCalled();
    expect(to.everything()).toEqual(before);
    expect(to.objectCount()).toBe(objects);
  });

  it("completes the source's own transferred task, adds no other task and leaves the other source's alone", async () => {
    const to = await transferred(TASK_A), other = taskRow(to, TASK_B), ids = to.rows("knowledge_tasks").map(row => row.id);
    expect(hub(to, completion()).status).toBe("published");
    expect(verify).toHaveBeenCalledOnce(); expect(read).toHaveBeenCalledOnce();
    expect(taskRow(to, TASK_A)).toMatchObject({ status: "done", revision: 2, description: expect.stringMatching(/\n\nCompletion summary\nShipped$/) });
    expect(taskRow(to, TASK_B)).toEqual(other);
    expect(to.rows("knowledge_tasks").map(row => row.id)).toEqual(ids);
    expect(to.rows("knowledge_import_sources").find(row => row.legacy_id === "DONE-one")).toMatchObject({ source_id: A, target_kind: "task_completion", target_id: TASK_A, target_revision: 2 });
    expect(to.objectCount()).toBe(2);
  });
});
