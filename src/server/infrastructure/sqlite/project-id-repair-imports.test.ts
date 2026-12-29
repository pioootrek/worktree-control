import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { terminalSafeJson } from "@/cli/upgrade";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { exact } from "./fixtures/exact-rows";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import {
  listRecordedImports, PROJECT_ID_IMPORT_LIMITS, ProjectIdImportError, type ProjectIdImportSelection, type RecordedImport, type RepairedImportSource,
} from "./project-id-repair-imports";
import { inspectSchema } from "./schema-inspection";

/**
 * The listing of recorded imports on synthetic in-memory databases, at the
 * released schema 49 and at the supported schema with a pending marker. The
 * pairs that verified evidence supplies are written out by hand; ownership,
 * the preflight and the evidence itself are the coordinator's.
 */
const AT = "2026-10-01T00:00:00.000Z", REPOSITORY = "/home/operator/private-hub", FAILURE = "private failure text";
const sha = (value: string) => createHash("sha256").update(value).digest("hex");
const UNREPAIRED: ProjectIdImportSelection = { state: "unrepaired" };
/** In byte order: a space, an embedded U+0000 after a conforming start, a leading U+FEFF. */
const SPACED = " my project", NUL = "ops\u0000old", BOM = "\uFEFFżółw";
const RAW_SOURCE = "hub\u0000\u202Esource";

const databases: Database.Database[] = [], templates = new Map<number, Buffer>();
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

function empty(target = 49): Database.Database {
  let template = templates.get(target);
  if (!template) {
    const source = unmanagedFixtureDatabase(":memory:");
    initializeSchema(source, true, current => { inspectSchema(current, target); }, { target });
    source.prepare("INSERT INTO remote_principals(id,kind,status) VALUES('former-owner','human','active')").run();
    if (target > 49) source.prepare("UPDATE upgrade_marker SET state='pending',plan_hash=NULL WHERE singleton=1").run();
    template = source.serialize();
    source.close();
    templates.set(target, template);
  }
  const database = unmanagedFixtureDatabase(template);
  databases.push(database);
  return database;
}
const project = (database: Database.Database, ...ids: string[]) => {
  for (const id of ids) database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'P','active',1,?,?)").run(id, AT, AT);
};
interface Import { target: string; id?: string; source?: string; actor?: string; method?: string; status?: "published" | "failed" | "staging"; at?: string; items?: number; repository?: string }
let imports = 0;
/** A batch as a release stored it: every derived field from the target of that time. Returns its ID. */
function batch(database: Database.Database, { target, source = "hub", actor = "installation", method = "installation_token", status = "published", at = AT, items = 2, repository = REPOSITORY, id }: Import): string {
  const commit = (++imports).toString(16).padStart(40, "0"), planHash = sha(`plan ${imports}`), planId = `hub:${source}:${commit}:${planHash.slice(0, 16)}`;
  const stored = id ?? `hub-import:${sha(`${planId}\0${target}`).slice(0, 24)}`;
  database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,expected_target_revision,
      actor_principal_id,authentication_method,status,cursor,total_items,created_at,updated_at,published_at,error) VALUES(?,?,?,?,?,?,?,'Operations',3,?,?,?,?,?,?,?,?,?)`)
    .run(stored, planId, planHash, source, repository, commit, target, actor, method, status, status === "published" ? items : 0, items, at, at, status === "published" ? at : null, status === "failed" ? FAILURE : null);
  return stored;
}
/** What the repair does to these rows; the batch IDs stay. */
function repair(database: Database.Database, mappings: ReadonlyArray<readonly [string, string]>): void {
  for (const [from, to] of mappings) {
    database.prepare("UPDATE knowledge_projects SET id=? WHERE id=?").run(to, from);
    database.prepare("UPDATE knowledge_import_batches SET target_project_id=? WHERE target_project_id=?").run(to, from);
  }
}
const repaired = (...pairs: ReadonlyArray<readonly [string, string, string]>): ProjectIdImportSelection => ({ state: "repaired", sources: pairs.map(([from, to, sourceId]) => ({ from, to, sourceId })) });
const reason = (operation: () => unknown) => { try { operation(); } catch (error) { if (error instanceof ProjectIdImportError) return error.reason; throw error; } return "accepted"; };
const ids = (entries: readonly RecordedImport[]) => entries.map(entry => entry.id);
/** One entry of a database whose only import was changed by `sql` after it was stored. */
function damaged(sql: string, input: Partial<Import> = {}): RecordedImport {
  const database = empty();
  project(database, SPACED);
  batch(database, { target: SPACED, ...input });
  database.exec(`UPDATE knowledge_import_batches SET ${sql}`);
  const page = listRecordedImports(database, UNREPAIRED);
  expect(page).toMatchObject({ count: 1, nextOffset: null });
  return page.imports[0];
}

describe.each([49, SUPPORTED_SCHEMA_VERSION])("recorded imports at schema %i", target => {
  /** Two authors, a raw source ID, an explicit batch ID and rows that are never listed. */
  function installation() {
    const database = empty(target);
    project(database, SPACED, NUL, BOM, "ops", "conforming");
    const listed = [
      batch(database, { target: SPACED, at: "2026-10-02T00:00:00.000Z" }),
      batch(database, { target: SPACED, at: "2026-10-03T00:00:00.000Z", id: "typed by hand", actor: "former-owner", method: "owner_session" }),
      batch(database, { target: NUL, source: RAW_SOURCE, method: "legacy_unknown" }),
    ];
    batch(database, { target: SPACED, status: "failed" });
    batch(database, { target: SPACED, status: "staging" });
    batch(database, { target: "conforming" });
    // The start of the old ID up to its U+0000 is another project.
    batch(database, { target: "ops" });
    return { database, listed };
  }
  const MAPPINGS = [[SPACED, "my-project"], [NUL, "ops-old"], [BOM, "turtle"]] as const;
  const PAIRS = repaired([SPACED, "my-project", "hub"], [NUL, "ops-old", RAW_SOURCE], [BOM, "turtle", "without-a-batch"]);

  it("lists every completed import into a project with an invalid ID as stored, without the path, and writes nothing", () => {
    const { database, listed } = installation(), before = exact(database);
    const page = listRecordedImports(database, UNREPAIRED);
    expect(exact(database)).toEqual(before);
    expect(page).toMatchObject({ count: 3, limit: 100, offset: 0, nextOffset: null, notListed: { unpublished: 2, operator: 0 } });
    expect(ids(page.imports)).toEqual(listed);

    const row = database.prepare("SELECT * FROM knowledge_import_batches WHERE id=?").get("typed by hand") as Record<string, unknown>;
    expect(page.imports[1]).toEqual({
      id: "typed by hand", planId: row.plan_id, planHash: row.plan_hash, sourceId: "hub", sourceCommit: row.source_commit, targetProjectId: SPACED, targetProjectName: "Operations",
      actorPrincipalId: "former-owner", authenticationMethod: "owner_session", createdAt: row.created_at, updatedAt: row.updated_at, publishedAt: row.published_at,
      recordedTargetProjectId: SPACED, idKind: "explicit", expectedTargetRevision: 3, status: "published", cursor: 2, totalItems: 2,
      sourceRepositoryPresent: true, errorPresent: false, verified: true, failedChecks: [], notShown: [],
    });
    expect(page.imports[0]).toMatchObject({ idKind: "derived", actorPrincipalId: "installation", verified: true });
    expect(page.imports[2]).toMatchObject({ idKind: "derived", sourceId: RAW_SOURCE, targetProjectId: NUL, authenticationMethod: "legacy_unknown", verified: true });
    for (const secret of [REPOSITORY, FAILURE]) expect(JSON.stringify(page)).not.toContain(secret);
  });

  it("lists the same results after the repair, with the recorded and the current project", () => {
    const { database } = installation(), before = listRecordedImports(database, UNREPAIRED);
    repair(database, MAPPINGS);
    const stored = exact(database), after = listRecordedImports(database, PAIRS), current = new Map<string | null, string>(MAPPINGS);
    expect(exact(database)).toEqual(stored);
    expect(after).toEqual({ ...before, imports: before.imports.map(entry => ({ ...entry, targetProjectId: current.get(entry.targetProjectId) })) });
    expect(after.imports.map(entry => [entry.recordedTargetProjectId, entry.targetProjectId, entry.idKind]))
      .toEqual([[SPACED, "my-project", "derived"], [SPACED, "my-project", "explicit"], [NUL, "ops-old", "derived"]]);
    // Nothing is left of the state before, and the repaired IDs do not open it.
    expect(listRecordedImports(database, UNREPAIRED)).toMatchObject({ count: 0, imports: [] });
  });

  it("does not list an import of another source or project that came after the repair", () => {
    const { database, listed } = installation();
    repair(database, MAPPINGS);
    for (const source of ["later", "Hub", "hub\u0000", "hub\u0000\u202E"]) batch(database, { target: "my-project", source });
    batch(database, { target: "ops-old", source: "hub" });
    batch(database, { target: "turtle" });
    expect(ids(listRecordedImports(database, PAIRS).imports)).toEqual(listed);
  });
});

it("leaves out and counts what the reserved operator imported", () => {
  const database = empty(SUPPORTED_SCHEMA_VERSION);
  project(database, SPACED);
  const other = batch(database, { target: SPACED });
  batch(database, { target: SPACED, actor: "operator", method: "local_lock" });
  expect(listRecordedImports(database, UNREPAIRED)).toMatchObject({ count: 1, imports: [{ id: other }], notListed: { unpublished: 0, operator: 1 } });
});

describe("pages of recorded imports", () => {
  function walk(database: Database.Database, selection: () => ProjectIdImportSelection) {
    const pages = [];
    for (let offset: number | null = 0; offset !== null;) {
      const page = listRecordedImports(database, selection(), offset);
      pages.push(page);
      offset = page.nextOffset;
    }
    return pages;
  }

  it("continues after 100 entries, by creation time and then ID, and skips or repeats none", () => {
    const database = empty();
    project(database, SPACED);
    const stored = Array.from({ length: 250 }, (_, index) => ({ at: `2026-10-0${1 + index % 3}T00:00:00.000Z`, id: `batch-${(index * 7919) % 250}` }));
    for (const entry of stored) batch(database, { target: SPACED, ...entry });
    const order = stored.sort((a, b) => a.at < b.at ? -1 : a.at > b.at ? 1 : a.id < b.id ? -1 : 1).map(entry => entry.id);
    const before = walk(database, () => UNREPAIRED);
    expect(before.map(page => [page.count, page.offset, page.imports.length, page.nextOffset])).toEqual([[250, 0, 100, 100], [250, 100, 100, 200], [250, 200, 50, null]]);
    expect(before.flatMap(page => ids(page.imports))).toEqual(order);
    repair(database, [[SPACED, "my-project"]]);
    expect(walk(database, () => repaired([SPACED, "my-project", "hub"])).flatMap(page => ids(page.imports))).toEqual(order);
  });

  it("ends a page at its byte bound, counted with every escape", () => {
    const database = empty();
    project(database, SPACED);
    const stored = Array.from({ length: 90 }, (_, index) => String(index).padStart(3, "0") + "\u202E\u0001".repeat(500));
    for (const id of stored) batch(database, { target: SPACED, id });
    const pages = walk(database, () => UNREPAIRED);
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.flatMap(page => ids(page.imports))).toEqual(stored);
    for (const page of pages) {
      const output = terminalSafeJson(JSON.stringify({ imports: page.imports }, null, 2));
      expect(Buffer.byteLength(output)).toBeLessThanOrEqual(PROJECT_ID_IMPORT_LIMITS.bytes);
      expect(JSON.parse(output)).toEqual({ imports: page.imports });
    }
  });

  it("refuses an offset that is not one of an entry, and accepts the first page of an empty listing", () => {
    const database = empty();
    expect(listRecordedImports(database, UNREPAIRED)).toEqual({ count: 0, limit: 100, offset: 0, nextOffset: null, imports: [], notListed: { unpublished: 0, operator: 0 } });
    project(database, SPACED);
    batch(database, { target: SPACED });
    for (const offset of [-1, 0.5, Number.NaN, 2 ** 53]) expect(reason(() => listRecordedImports(database, UNREPAIRED, offset)), String(offset)).toBe("offset_invalid");
    expect(reason(() => listRecordedImports(database, UNREPAIRED, 1))).toBe("offset_out_of_range");
  });
});

describe("a stored row that cannot be taken as it is", () => {
  it("shows the exact text at the released bounds and never the path", () => {
    const source = "\u202Eż".repeat(80), entry = damaged("cursor=cursor", { source, repository: "/ż".repeat(2_048) });
    expect(entry).toMatchObject({ sourceId: source, idKind: "derived", sourceRepositoryPresent: true, verified: true, notShown: [] });
    expect(JSON.stringify(entry)).not.toContain("/ż");
  });

  it("marks a batch ID that is too long to show and gives only its start, which no field holds as a value", () => {
    const id = "é".repeat(5_000), entry = damaged("cursor=cursor", { id });
    expect(entry).toMatchObject({ id: null, idKind: "explicit", verified: true, notShown: [{ field: "id", reason: "too_long", bytes: 10_000, start: "é".repeat(200) }] });
    expect(damaged("cursor=cursor", { id: "" })).toMatchObject({ id: "", idKind: "explicit", verified: true, notShown: [] });
  });

  it.each<[string, string, Partial<RecordedImport>]>([
    ["a source ID that is not UTF-8", "source_id=CAST(X'6875FF' AS TEXT)", { sourceId: null, idKind: "derived", failedChecks: ["stored_text", "plan_id"], notShown: [{ field: "sourceId", reason: "invalid_utf8", bytes: 3 }] }],
    ["a batch ID that is not UTF-8", "id=CAST(X'FF' AS TEXT)", { id: null, idKind: "explicit", failedChecks: ["stored_text"], notShown: [{ field: "id", reason: "invalid_utf8", bytes: 1 }] }],
    ["a name that is a blob", "target_project_name=X'4F'", { targetProjectName: null, failedChecks: ["stored_text"], notShown: [{ field: "targetProjectName", reason: "not_text", bytes: 1 }] }],
    ["a plan ID beyond its bound", "plan_id=printf('%.*c',700,'p')", { planId: null, idKind: null, failedChecks: ["stored_text", "plan_id"], notShown: [{ field: "planId", reason: "too_long", bytes: 700, start: "p".repeat(200) }] }],
    ["a plan ID of another form", "plan_id='plan'", { planId: "plan", idKind: null, failedChecks: ["plan_id"] }],
    ["a plan hash in upper case", "plan_hash=upper(plan_hash)||''", { failedChecks: ["plan_hash", "plan_id"] }],
    ["an empty name", "target_project_name=''", { targetProjectName: "", failedChecks: ["stored_text"] }],
    ["a stored error", `error='${FAILURE}'`, { errorPresent: true, failedChecks: ["error"] }],
    ["an unfinished cursor", "cursor=1", { cursor: 1, totalItems: 2, failedChecks: ["progress"] }],
    ["a cursor that is text", "cursor='many'", { cursor: null, failedChecks: ["progress"] }],
    ["a revision that is text", "expected_target_revision='many'", { expectedTargetRevision: null, failedChecks: ["expected_revision"] }],
    ["no publication time", "published_at=NULL", { publishedAt: null, failedChecks: ["stored_text", "timestamps"], notShown: [{ field: "publishedAt", reason: "not_text", bytes: null }] }],
    ["another form of a time", "created_at='2026-10-01'", { createdAt: "2026-10-01", failedChecks: ["timestamps"] }],
    ["a repository beyond its bound", "source_repository=printf('%.*c',20000,'r')", { sourceRepositoryPresent: true, failedChecks: ["stored_text"], notShown: [] }],
  ])("lists %s as unverified and names the check", (_name, sql, expected) => {
    const entry = damaged(sql);
    expect(entry).toMatchObject({ ...expected, verified: false });
    for (const hidden of [REPOSITORY, FAILURE, "\uFFFD", "r".repeat(50)]) expect(JSON.stringify(entry)).not.toContain(hidden);
  });

  it("lists an import whose author is gone, and one into a project whose ID is not UTF-8", () => {
    const database = empty();
    project(database, SPACED);
    batch(database, { target: SPACED });
    database.pragma("foreign_keys = OFF");
    database.exec("UPDATE knowledge_import_batches SET actor_principal_id='nobody',target_project_id=CAST(X'FE' AS TEXT); UPDATE knowledge_projects SET id=CAST(X'FE' AS TEXT)");
    expect(listRecordedImports(database, UNREPAIRED).imports).toMatchObject([{ actorPrincipalId: "nobody", targetProjectId: null, recordedTargetProjectId: null, idKind: null,
      failedChecks: ["stored_text", "author"], notShown: [{ field: "targetProjectId", reason: "invalid_utf8", bytes: 1 }] }]);
  });
});

describe("the selection after a repair", () => {
  const A = [" a", "a", "hub"] as const, B = [" b", "b", "hub"] as const;

  it.each<[string, ReadonlyArray<readonly [string, string, string]>]>([
    ["projects out of order", [B, A]],
    ["a pair twice", [A, A]],
    ["sources out of order", [[" a", "a", "z"], A]],
    ["two new IDs of one project", [A, [" a", "b", "z"]]],
    ["one new ID of two projects", [A, [" b", "a", "hub"]]],
    ["an old ID inside the grammar", [["a", "b", "hub"]]],
    ["a new ID outside the grammar", [[" a", "a\u0000", "hub"]]],
    ["an empty source ID", [[" a", "a", ""]]],
    ["a source ID with a lone surrogate", [[" a", "a", "\uD800"]]],
    ["a source ID beyond its bound", [[" a", "a", "s".repeat(161)]]],
  ])("refuses %s", (_name, pairs) => {
    expect(reason(() => listRecordedImports(empty(), repaired(...pairs)))).toBe("selection_invalid");
  });

  it("refuses a state that is neither, so refused evidence never lists as none", () => {
    for (const selection of [{ state: "refused" }, { state: "absent" }, { state: "repaired" }, {}]) {
      expect(reason(() => listRecordedImports(empty(), selection as ProjectIdImportSelection)), JSON.stringify(selection)).toBe("selection_invalid");
    }
  });

  it("refuses more sources than the bound and reads no further", () => {
    let read = 0;
    function* endless(): Generator<RepairedImportSource> { for (;;) yield { from: " a", to: "a", sourceId: String(read++).padStart(9, "0") }; }
    expect(reason(() => listRecordedImports(empty(), { state: "repaired", sources: endless() }))).toBe("selection_bounds");
    expect(read).toBe(PROJECT_ID_IMPORT_LIMITS.sources + 1);
  });

  it("gives no page when the evidence fails while it is read, even after an entry", () => {
    const database = empty(), failure = new Error("evidence");
    project(database, "a");
    batch(database, { target: "a" });
    function* failing(): Generator<RepairedImportSource> { yield { from: " a", to: "a", sourceId: "hub" }; yield { from: " b", to: "b", sourceId: "hub" }; throw failure; }
    expect(() => listRecordedImports(database, { state: "repaired", sources: failing() })).toThrow(failure);
    // The connection is free again.
    expect(() => project(database, "b")).not.toThrow();
  });
});
