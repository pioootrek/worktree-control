import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { unmanagedFixtureDatabase } from "@/server/unmanaged-sqlite-fixture";
import { exact, plain } from "./fixtures/exact-rows";
import { schemaAt49 } from "./fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import { inspectProjectIdLinks, ProjectIdLinkError, rewriteProjectIdLinks, type ProjectIdLinkReport, type ProjectIdMapping } from "./project-id-repair-links";
import { inventoryDifference, positionName, PROJECT_ID_REPAIR_POSITIONS, projectIdPositions, type ProjectIdPosition } from "./project-id-repair-links-inventory";
import { inspectSchema } from "./schema-inspection";

/**
 * The SQLite part of the project ID repair on synthetic in-memory databases:
 * the released schema 49, and the supported schema with a pending upgrade,
 * reached from 49 as an installation reaches it. The rewrite runs as an act of
 * `initializeSchema`, as the repair will run it, so the integrity, foreign key
 * and structure checks follow it.
 */
const AT = "2026-12-29T20:00:00.000Z", SCHEMAS = [49, SUPPORTED_SCHEMA_VERSION];
const OLD = "old one", NEW = "new-one", ONE: readonly ProjectIdMapping[] = [{ from: OLD, to: NEW }];

const databases: Database.Database[] = [], templates = new Map<string, Buffer>();
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

/** A copy of the database `build` makes, which runs once per key. */
function copied(key: string, build: (database: Database.Database) => void): Database.Database {
  let template = templates.get(key);
  if (!template) {
    const source = unmanagedFixtureDatabase();
    try { build(source); template = source.serialize(); } finally { source.close(); }
    templates.set(key, template);
  }
  const database = unmanagedFixtureDatabase(template);
  databases.push(database);
  return database;
}
/** Schema 49 with the rows of `fill`, then the structural steps up to `schema`, which leave the upgrade pending. */
const at = (schema: number, key: string, fill: (database: Database.Database) => void) => copied(`${key} ${schema}`, database => {
  schemaAt49(database);
  fill(database);
  if (schema > 49) initializeSchema(database, false, current => { inspectSchema(current, schema); }, { target: schema });
});

const project = (database: Database.Database, id: unknown, status = "active") =>
  database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,?,?,3,?,?)").run(id, "Name", status, AT, AT);
function history(database: Database.Database, projectId: string, kind: string, recordId: string, previous: string | null): void {
  database.prepare(`INSERT INTO knowledge_history(project_id,record_kind,record_id,operation,previous_json,principal_id,authentication_method,revision,created_at)
    VALUES(?,?,?,'updated',?,'installation','none',1,?)`).run(projectId, kind, recordId, previous, AT);
}
let commits = 0;
function batch(database: Database.Database, target: unknown, status: string, source: unknown = "hub"): void {
  const commit = String(++commits).padStart(40, "0");
  database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,actor_principal_id,
    authentication_method,status,cursor,total_items,created_at,updated_at) VALUES(?,?,?,?,'/hub',?,?,'Name','installation','none',?,0,0,?,?)`)
    .run(`batch-${commits}`, `hub:${commit}`, "b".repeat(64), source, commit, target, status, AT, AT);
}

/** One project outside the grammar and one inside. */
const single = (schema: number) => at(schema, "single", database => { project(database, "kept"); project(database, OLD); });

/**
 * Runs the rewrite as an act of the schema owner and returns its report.
 * `then` runs after it, inside the same transaction.
 */
function repair(database: Database.Database, schema: number, mappings: readonly ProjectIdMapping[], then: () => void = () => {}): ProjectIdLinkReport {
  const reports: ProjectIdLinkReport[] = [];
  initializeSchema(database, false, current => { inspectSchema(current, schema); }, {
    target: schema, acts: current => { reports.push(rewriteProjectIdLinks(current, schema, mappings)); then(); },
  });
  return reports[0]!;
}
/** The parts of a refusal, or "accepted". Any other error is thrown on. */
function refusal(operation: () => unknown): unknown {
  try { operation(); } catch (error) {
    if (error instanceof ProjectIdLinkError) return [error.code, error.position, error.mapping];
    throw error;
  }
  return "accepted";
}
const inspected = (database: Database.Database, schema: number, mappings: readonly ProjectIdMapping[] = ONE) => refusal(() => inspectProjectIdLinks(database, schema, mappings));

type Rows = ReturnType<typeof exact>;
/** Every row but the security checkpoint, whose epoch each covered write changes. */
function rowsOf(database: Database.Database): Rows {
  const rows = exact(database);
  delete rows.security_checkpoint;
  return rows;
}
const text = (value: string) => `text:${Buffer.from(value, "utf8").toString("hex")}`;

/**
 * Writes one row past every guard: no foreign keys, checks or triggers.
 * Required columns without a value in `values` get one that means nothing.
 */
let fillers = 0;
function plant(database: Database.Database, table: string, values: Readonly<Record<string, unknown>>): void {
  database.pragma("foreign_keys = OFF");
  database.pragma("ignore_check_constraints = ON");
  for (const name of database.prepare("SELECT name FROM sqlite_master WHERE type='trigger'").pluck().all() as string[]) database.exec(`DROP TRIGGER "${name}"`);
  const row: Record<string, unknown> = {};
  for (const column of database.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; type: string; notnull: number; dflt_value: string | null; pk: number }>) {
    if (!(column.notnull && column.dflt_value === null) && !(column.pk && column.type === "TEXT")) continue;
    fillers++;
    row[column.name] = column.type === "INTEGER" ? 10_000 + fillers : column.name.endsWith("_json") ? "{}" : `filler-${fillers}`;
  }
  Object.assign(row, values);
  database.prepare(`INSERT INTO ${table}(${Object.keys(row).join(",")}) VALUES(${Object.keys(row).map(() => "?").join(",")})`).run(...Object.values(row));
}
/** The value of the other column a position depends on, as in `record_kind='project'`. */
function condition({ where }: ProjectIdPosition): Record<string, string> {
  if (where === undefined) return {};
  const [, column, value] = /^(\w+)='(\w+)'$/.exec(where)!;
  return { [column!]: value! };
}
const positions = (schema: number, ...dispositions: ReadonlyArray<ProjectIdPosition["disposition"]>) => projectIdPositions(schema).filter(({ disposition }) => dispositions.includes(disposition));

describe.each(SCHEMAS)("inventory at schema %i", schema => {
  it("classifies every table and column, and nothing the schema lacks", () => {
    expect(inventoryDifference(single(schema), schema)).toEqual({ unknown: [], missing: [] });
  });

  it("covers every foreign key to a project, and every other project ID column names a registration or a remote identity", () => {
    const database = single(schema), known = new Set(projectIdPositions(schema).map(positionName)), foreign: string[] = [], named: string[] = [];
    for (const table of database.prepare("SELECT name FROM sqlite_master WHERE type='table'").pluck().all() as string[]) {
      for (const key of database.prepare(`PRAGMA foreign_key_list("${table}")`).all() as Array<{ table: string; from: string }>) if (key.table === "knowledge_projects") foreign.push(`${table}.${key.from}`);
      for (const { name } of database.prepare(`PRAGMA table_info("${table}")`).all() as Array<{ name: string }>) if (/project_?id/i.test(name)) named.push(`${table}.${name}`);
    }
    expect(foreign).toContain("knowledge_threads.project_id");
    expect(foreign.filter(position => !known.has(position))).toEqual([]);
    expect(named.filter(position => !known.has(position)).sort()).toEqual([
      "audit_events.project_id", "dev_environment_vaults.project_id", "human_runtime_intents.project_id", "human_test_run_requesters.project_id",
      "knowledge_project_runtime_links.runtime_project_id", "remote_principal_project_grants.project_id",
      // Step 63 moved the remote identity to its own column and gave `project_id` to the Knowledge project.
      schema === 49 ? "remote_verification_requests.project_id" : "remote_verification_requests.identity_project_id",
      "remote_worker_project_grants.local_project_id", "remote_worker_project_grants.project_id", "reservations.project_id", "runtime_credential_scopes.project_id",
      "runtime_delegations.project_id", "runtime_human_memberships.project_id", "test_run_requesters.project_id", "test_run_summaries.project_id", "test_runs.project_id",
      "test_summary_coverage.project_id", "worktree_storage_samples.project_id",
    ]);
  });

  it("refuses a database with another column, table or view, or without one", () => {
    const cases: ReadonlyArray<readonly [string, { unknown: string[]; missing: string[] }]> = [
      ["ALTER TABLE knowledge_threads ADD COLUMN second_project_id TEXT", { unknown: ["knowledge_threads.second_project_id"], missing: [] }],
      ["CREATE TABLE later_step(project_id TEXT)", { unknown: ["later_step.project_id"], missing: [] }],
      ["CREATE VIEW later_view AS SELECT id FROM knowledge_projects", { unknown: ["later_view.id"], missing: [] }],
      ["DROP TABLE dev_environment_vaults", { unknown: [], missing: ["dev_environment_vaults.ciphertext", "dev_environment_vaults.project_id", "dev_environment_vaults.version"] }],
    ];
    for (const [sql, difference] of cases) {
      const database = single(schema);
      database.exec(sql);
      expect(inventoryDifference(database, schema), sql).toEqual(difference);
      expect(inspected(database, schema), sql).toEqual(["inventory_mismatch", null, null]);
    }
  });
});

/** Old IDs a release could store, each a trap of its own; their order here does not matter. */
const RICH = ["old\u0000project", "my project"];
const FROM = [...RICH, "old\u0000other", "My project", "my project 2", "  ", " lead", "-dash", "_under", "a/b", "\uFEFFżółw", "\uFFFD", "ż".repeat(160), `${"x".repeat(159)}!`];
const MAPPINGS: readonly ProjectIdMapping[] = FROM.sort((left, right) => Buffer.compare(Buffer.from(left), Buffer.from(right))).map((from, index) => ({ from, to: `p-${index}` }));
const target = (from: string) => MAPPINGS.find(mapping => mapping.from === from)!.to;

/** Every kind of row an old release wrote for a project, with record IDs derived from its ID and its ID in free text. */
function records(database: Database.Database, id: string, number: number): void {
  const run = (sql: string, ...values: unknown[]) => database.prepare(sql).run(...values);
  const key = `${number}`, thread = `thread of ${id}`, task = `task ${key}`;
  run(`INSERT INTO projects(id,name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at) VALUES(?,?,?,?,'node','[]','/',1000,?,?)`,
    `registration-${key}`, id, `/code/${key}`, 4000 + number, AT, AT);
  run("INSERT INTO knowledge_project_runtime_links(knowledge_project_id,runtime_project_id,linked_at) VALUES(?,?,?)", id, `registration-${key}`, AT);
  run("INSERT INTO knowledge_project_grants(principal_id,project_id,permissions_json) VALUES('installation',?,'[]')", id);
  run("INSERT INTO knowledge_role_bindings(principal_id,project_id,role,revision,updated_at) VALUES('installation',?,'reader',1,?)", id, AT);
  run("INSERT INTO knowledge_threads(id,project_id,title,body,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,1,'installation',?,?)", thread, id, id, id, AT, AT);
  run("INSERT INTO knowledge_replies(id,project_id,thread_id,body,revision,created_by,created_at,updated_at) VALUES(?,?,?,?,1,'installation',?,?)", `reply ${key}`, id, thread, id, AT, AT);
  run(`INSERT INTO knowledge_tasks(id,project_id,title,description,status,priority,revision,created_by,created_at,updated_at,current_state_json)
    VALUES(?,?,?,?,'open','later',1,'installation',?,?,?)`, task, id, id, id, AT, AT, JSON.stringify({ summary: id }));
  run(`INSERT INTO knowledge_relations(id,project_id,type,source_kind,source_id,target_kind,target_id,revision,created_by,created_at)
    VALUES(?,?,'relates_to','task',?,'thread',?,1,'installation',?)`, `relation ${key}`, id, task, thread, AT);
  run(`INSERT INTO knowledge_memories(id,project_id,title,body,category,tags_json,sources_json,status,revision,created_by,created_at,updated_at)
    VALUES(?,?,?,?,'note',?,'[]','active',1,'installation',?,?)`, `memory ${key}`, id, id, id, JSON.stringify([id]), AT, AT);
  run(`INSERT INTO knowledge_attachments(id,project_id,record_kind,record_id,filename,media_type,size,sha256,created_by,created_at)
    VALUES(?,?,'task',?,?,'text/plain',1,?,'installation',?)`, `attachment ${key}`, id, task, id, "a".repeat(64), AT);
  history(database, id, "project", id, null);
  history(database, id, "project", id, JSON.stringify({ id, name: id, status: "active", revision: 1 }));
  history(database, id, "project", id, JSON.stringify({ projectId: id, runtimeProjectId: null, linkedAt: AT }));
  history(database, id, "thread", thread, JSON.stringify({ id: thread, projectId: id, title: id, body: `about ${id}` }));
  run("INSERT INTO knowledge_idempotency(principal_id,project_id,operation,idempotency_key,request_hash,result_json,created_at) VALUES('installation',?,'create',?,?,?,?)",
    id, key, "c".repeat(64), JSON.stringify({ id: thread, projectId: id }), AT);
  for (const status of ["published", "published", "failed", "staging"]) batch(database, id, status, status === "failed" ? "broken" : "hub");
  for (const source of ["hub", " carried\u0000"]) {
    run(`INSERT INTO knowledge_import_sources(id,project_id,source_id,source_repository,source_commit,source_path,source_sha256,mapping_version,original_payload_json,created_at)
      VALUES(?,?,?,'/hub','c','path',?,2,?,?)`, `${source} for ${id}`, id, source, "d".repeat(64), JSON.stringify({ projectId: id }), AT);
  }
  run("INSERT INTO audit_events(project_id,event_type,actor,details_json,created_at) VALUES(?,'linked','local',?,?)", `registration-${key}`, JSON.stringify({ knowledgeProjectId: id }), AT);
  run("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('project','local',?,?)", JSON.stringify({ projectId: id }), AT);
}
const populated = (schema: number) => at(schema, "populated", database => {
  project(database, "kept");
  for (const { from } of MAPPINGS) project(database, from, from === "a/b" ? "archived" : "active");
  [...RICH, "kept"].forEach((id, index) => { records(database, id, index + 1); });
  // A transfer can bring a snapshot that names another project into one that keeps its ID.
  history(database, "kept", "thread", "moved", JSON.stringify({ id: "moved", projectId: "my project" }));
  // Imports into projects that were never created. The repair has no ID for them.
  batch(database, "never made", "failed");
  batch(database, "never-made", "failed");
});

/** The columns the repair rewrites, written here again on purpose. */
const REWRITTEN: Readonly<Record<string, string>> = {
  knowledge_projects: "id", knowledge_project_grants: "project_id", knowledge_role_bindings: "project_id", knowledge_project_runtime_links: "knowledge_project_id", knowledge_threads: "project_id",
  knowledge_replies: "project_id", knowledge_tasks: "project_id", knowledge_relations: "project_id", knowledge_memories: "project_id", knowledge_attachments: "project_id",
  knowledge_history: "project_id", knowledge_idempotency: "project_id", knowledge_import_batches: "target_project_id", knowledge_import_sources: "project_id",
};
/** `before` with every reference to an old ID replaced and nothing else. */
function renamed(before: Rows): Rows {
  const after = structuredClone(before), cells = new Map(MAPPINGS.map(({ from, to }) => [text(from), text(to)])), ids = new Map(MAPPINGS.map(({ from, to }) => [from, to]));
  for (const [table, column] of Object.entries(REWRITTEN)) for (const row of Object.values(after[table]!)) row[column] = cells.get(row[column]!) ?? row[column]!;
  for (const row of Object.values(after.knowledge_history!)) {
    const own = row.record_kind === text("project");
    if (own) row.record_id = cells.get(row.record_id!) ?? row.record_id!;
    if (row.previous_json === "null") continue;
    const snapshot = JSON.parse(String(plain(row.previous_json!))) as Record<string, unknown>;
    for (const key of own ? ["id", "projectId"] : ["projectId"]) {
      const value = snapshot[key];
      if (typeof value === "string") snapshot[key] = ids.get(value) ?? value;
    }
    row.previous_json = text(JSON.stringify(snapshot));
  }
  return after;
}

describe.each(SCHEMAS)("repair at schema %i", schema => {
  it("reports each mapping with its rows, imports and retained history, and writes nothing", () => {
    const database = populated(schema), before = exact(database);
    database.pragma("query_only = ON");
    const report = inspectProjectIdLinks(database, schema, MAPPINGS);
    expect(exact(database)).toEqual(before);

    expect(report).toMatchObject({ schema, unresolvedImportBatches: 1 });
    expect(report.mappings.map(({ from, to }) => ({ from, to }))).toEqual(MAPPINGS);
    const of = (from: string) => report.mappings.find(mapping => mapping.from === from);
    const rows = {
      ...Object.fromEntries(Object.entries(REWRITTEN).filter(([table]) => table !== "knowledge_projects").map(([table, column]) => [`${table}.${column}`, 1])),
      "knowledge_history.project_id": 4, "knowledge_history.record_id": 3, "knowledge_history.previous_json": 3, "knowledge_import_batches.target_project_id": 4, "knowledge_import_sources.project_id": 2,
    };
    const rich = { status: "active", importBatches: { staging: 1, published: 2, failed: 1 }, importSources: 3,
      retained: { "audit_events.details_json": 1, "controller_audit_events.details_json": 1, "knowledge_idempotency.result_json": 1 } };
    expect(of("old\u0000project")).toEqual({ from: "old\u0000project", to: target("old\u0000project"), ...rich, rows });
    expect(of("my project")).toEqual({ from: "my project", to: target("my project"), ...rich, rows: { ...rows, "knowledge_history.previous_json": 4 } });
    for (const { from, to } of MAPPINGS.filter(mapping => !RICH.includes(mapping.from))) {
      expect(of(from)).toEqual({ from, to, status: from === "a/b" ? "archived" : "active", rows: {}, importBatches: { staging: 0, published: 0, failed: 0 }, importSources: 0, retained: {} });
    }
  });

  it("rewrites every reference and nothing else: no receipt, audit event, origin or marker", () => {
    const database = populated(schema), before = rowsOf(database), installation = () => database.prepare("SELECT installation FROM security_checkpoint").pluck().get(), identity = installation();
    const report = inspectProjectIdLinks(database, schema, MAPPINGS);
    expect(repair(database, schema, MAPPINGS)).toEqual(report);
    expect(rowsOf(database)).toEqual(renamed(before));
    expect(installation()).toBe(identity);
    // A second run finds the new IDs taken; it never rewrites twice.
    expect(inspected(database, schema, MAPPINGS)).toEqual(["target_in_use", null, 0]);
  });

  it("leaves nothing behind when a later act fails", () => {
    const database = populated(schema), before = exact(database);
    expect(() => repair(database, schema, MAPPINGS, () => { throw new Error("later act"); })).toThrow("later act");
    expect(exact(database)).toEqual(before);
  });

  it("replaces only the characters of a snapshot's own project ID", () => {
    const database = single(schema);
    const cases: ReadonlyArray<readonly [string, string, string]> = [
      ["thread", ` { "projectId" : "old\\u0020one" , "n":1.50, "body":"old one", "deep":{"projectId":"old one"}, "projectId":"old one" }\n`,
        ` { "projectId" : "new-one" , "n":1.50, "body":"old one", "deep":{"projectId":"old one"}, "projectId":"new-one" }\n`],
      ["thread", `{"id":"old one","a\\"projectId":"old one","b":"\\\\","\\u0070rojectId":"old one"}`, `{"id":"old one","a\\"projectId":"old one","b":"\\\\","\\u0070rojectId":"new-one"}`],
      ["project", `{"list":["id","old one"],"id":"old one","name":"old one"}`, `{"list":["id","old one"],"id":"new-one","name":"old one"}`],
      ["project", `{"id":"kept","projectId":["old one"]}`, `{"id":"kept","projectId":["old one"]}`],
      ["project", `[{"id":"old one"}]`, `[{"id":"old one"}]`],
      ["project", `"old one"`, `"old one"`],
      ["project", "null", "null"],
    ];
    for (const [kind, previous] of cases) history(database, "kept", kind, "record", previous);
    expect(repair(database, schema, ONE).mappings[0]!.rows).toEqual({ "knowledge_history.previous_json": 3 });
    expect(database.prepare("SELECT previous_json FROM knowledge_history ORDER BY id").pluck().all()).toEqual(cases.map(([, , after]) => after));
  });

  it("leaves a registration, a remote identity and free text that look like the old ID alone", () => {
    const database = single(schema);
    for (const position of positions(schema, "reserved")) plant(database, position.table, { [position.column]: OLD });
    const owned = { project_id: "kept", created_by: "installation" };
    plant(database, "knowledge_tasks", { ...owned, current_state_json: JSON.stringify({ note: OLD, [OLD]: 1 }) });
    plant(database, "knowledge_memories", { ...owned, approval_json: "not JSON" });
    const before = rowsOf(database);
    database.transaction(() => { rewriteProjectIdLinks(database, schema, ONE); }).immediate();
    const after = structuredClone(before);
    for (const row of Object.values(after.knowledge_projects!)) if (row.id === text(OLD)) row.id = text(NEW);
    expect(rowsOf(database)).toEqual(after);
  });

  it("repairs more projects than one listing or one page of rows holds", () => {
    const database = single(schema), mappings: ProjectIdMapping[] = [];
    database.transaction(() => {
      for (let index = 0; index < 1_203; index++) {
        const suffix = String(index).padStart(4, "0"), from = `many ${suffix}`;
        mappings.push({ from, to: `many-${suffix}` });
        project(database, from);
        history(database, from, "project", from, JSON.stringify({ id: from }));
      }
    })();
    mappings.push(...ONE);
    const report = repair(database, schema, mappings);
    expect(report.mappings).toHaveLength(1_204);
    expect(report.mappings.slice(0, -1).every(({ rows }) => rows["knowledge_history.project_id"] === 1 && rows["knowledge_history.record_id"] === 1 && rows["knowledge_history.previous_json"] === 1)).toBe(true);
    expect(database.prepare("SELECT id FROM knowledge_projects ORDER BY id").pluck().all()).toEqual(["kept", ...mappings.map(({ to }) => to)].sort());
    expect(database.prepare("SELECT count(*) FROM knowledge_history WHERE project_id=record_id AND previous_json=json_object('id',project_id)").pluck().get()).toBe(1_203);
  });
});

describe("refused states", () => {
  it("accepts only the released schema and the supported one with a pending upgrade, named by the caller", () => {
    expect(inspected(single(49), SUPPORTED_SCHEMA_VERSION)).toEqual(["schema_unsupported", null, null]);
    expect(inspected(single(SUPPORTED_SCHEMA_VERSION), 49)).toEqual(["schema_unsupported", null, null]);
    for (const schema of [50, SUPPORTED_SCHEMA_VERSION - 1]) {
      const between = single(schema);
      for (const named of [49, schema, SUPPORTED_SCHEMA_VERSION]) expect(inspected(between, named), `${schema} as ${named}`).toEqual(["schema_unsupported", null, null]);
    }
    const complete = single(SUPPORTED_SCHEMA_VERSION);
    complete.prepare("UPDATE upgrade_marker SET state='complete',plan_hash=? WHERE singleton=1").run("a".repeat(64));
    expect(inspected(complete, SUPPORTED_SCHEMA_VERSION)).toEqual(["state_unsupported", null, null]);
  });

  it.each(SCHEMAS)("rewrites only inside a transaction with foreign keys off (schema %i)", schema => {
    const database = single(schema), before = exact(database), refused = ["transaction_required", null, null];
    const rewrite = () => refusal(() => rewriteProjectIdLinks(database, schema, ONE));
    expect(rewrite()).toEqual(refused);
    expect(database.transaction(rewrite).immediate()).toEqual(refused);
    database.pragma("foreign_keys = OFF");
    expect(rewrite()).toEqual(refused);
    expect(exact(database)).toEqual(before);
    expect(database.transaction(rewrite).immediate()).toBe("accepted");
  });

  it.each(SCHEMAS)("verifies the result and rolls back a write it did not make (schema %i)", schema => {
    const cases: ReadonlyArray<readonly [string, unknown]> = [
      // A reference that kept the old ID, a lost row, and a project with another status.
      ["AFTER UPDATE ON knowledge_threads BEGIN UPDATE knowledge_threads SET project_id=OLD.project_id WHERE rowid=NEW.rowid; END", ["verification_failed", "knowledge_threads.project_id", null]],
      ["AFTER UPDATE ON knowledge_projects BEGIN DELETE FROM knowledge_attachments; END", ["verification_failed", "knowledge_attachments.project_id", null]],
      ["AFTER UPDATE OF id ON knowledge_projects BEGIN UPDATE knowledge_projects SET status='archived'; END", ["verification_failed", null, null]],
    ];
    for (const [body, expected] of cases) {
      const database = populated(schema);
      database.exec(`CREATE TRIGGER interference ${body}`);
      const before = exact(database);
      expect(refusal(() => repair(database, schema, MAPPINGS)), body).toEqual(expected);
      expect(exact(database), body).toEqual(before);
    }
  });
});

describe("refused mappings", () => {
  it("refuses a malformed, conforming, repeated or unordered entry by its index, without stored text", () => {
    const database = single(49), second = { from: "older one", to: "older-one" };
    const cases: ReadonlyArray<readonly [string, readonly unknown[], number | null]> = [
      ["no entry", [], null],
      ["no object", [null], 0],
      ["no text", [{ from: 1, to: NEW }], 0],
      ["no new ID", [{ from: OLD }], 0],
      ["an ID a current installation admits", [{ from: "kept", to: NEW }], 0],
      ["an empty old ID", [{ from: "", to: NEW }], 0],
      ["an old ID over 160 units", [{ from: " ".repeat(161), to: NEW }], 0],
      ["an unpaired surrogate", [{ from: "\uD800", to: NEW }], 0],
      ...["", "new one", "-new", "new\n", "new\u0000", "żółw", "n".repeat(161)].map(to => [`new ID ${JSON.stringify(to)}`, [{ from: OLD, to }], 0] as const),
      ["a repeated old ID", [ONE[0], { from: OLD, to: "other" }], 1],
      ["a repeated new ID", [ONE[0], { ...second, to: NEW }], 1],
      ["another order", [second, ONE[0]], 1],
      // Byte order, not the order of UTF-16 units: U+FFFD sorts before U+1F600.
      ["the order of UTF-16 units", [{ from: "\u{1F600}", to: "a" }, { from: "\uFFFD", to: "b" }], 1],
    ];
    for (const [name, mappings, index] of cases) expect(inspected(database, 49, mappings as readonly ProjectIdMapping[]), name).toEqual(["mapping_invalid", null, index]);
    expect(() => inspectProjectIdLinks(database, 49, [{ from: OLD, to: "kept" }])).toThrow(/^Project ID repair refused: target_in_use\.$/);
  });

  it("requires every stored ID outside the grammar and no other", () => {
    const database = single(49);
    expect(inspected(database, 49, [{ from: "nobody here", to: "nobody" }, ...ONE])).toEqual(["mapping_unknown", null, 0]);
    // Neither a prefix, another case nor other white space is the stored ID.
    for (const from of ["old one ", "Old one", "old\u00A0one", "old one\u0000"]) expect(inspected(database, 49, [{ from, to: NEW }]), JSON.stringify(from)).toEqual(["mapping_incomplete", null, null]);
    project(database, "old one\u0000");
    expect(inspected(database, 49)).toEqual(["mapping_incomplete", null, null]);
    expect(inspected(database, 49, [...ONE, { from: "old one\u0000", to: "new-two" }])).toBe("accepted");
  });

  it("refuses a stored project ID that no release could write", () => {
    for (const [name, value] of [["text that is not UTF-8", "CAST(X'6F80' AS TEXT)"], ["a BLOB", "X'6F6C64'"], ["the old ID as a BLOB", "X'6F6C64206F6E65'"], ["NULL", "NULL"], ["empty", "''"],
      ["161 units", `'${"ż".repeat(161)}'`], ["more bytes than 160 units", `'${"ż".repeat(400)}'`]] as const) {
      const database = single(49);
      database.exec(`INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(${value},'Name','active',1,'${AT}','${AT}')`);
      expect(inspected(database, 49), name).toEqual(["project_id_unreadable", null, null]);
    }
  });
});

describe.each(SCHEMAS)("refused references at schema %i", schema => {
  it("never reuses an ID that any namespace or reference holds", () => {
    expect(inspected(single(schema), schema, [{ from: OLD, to: "kept" }])).toEqual(["target_in_use", null, 0]);
    const held = positions(schema, "project", "reserved", "refused");
    expect(held.map(positionName)).toEqual(expect.arrayContaining(["projects.id", "remote_project_identities.id", "knowledge_import_batches.target_project_id"]));
    for (const position of held) {
      const database = single(schema);
      plant(database, position.table, { [position.column]: NEW, ...condition(position) });
      expect(inspected(database, schema), positionName(position)).toEqual(["target_in_use", positionName(position), 0]);
    }
    const database = single(schema);
    history(database, "kept", "project", "kept", JSON.stringify({ id: NEW }));
    expect(inspected(database, schema)).toEqual(["target_in_use", "knowledge_history.previous_json", 0]);
  });

  it("refuses an old ID where only the new authorization or a current record could name one", () => {
    const columns = positions(schema, "refused");
    expect(columns.length > 0).toBe(schema > 49);
    for (const position of columns) {
      const database = single(schema);
      plant(database, position.table, { [position.column]: OLD, ...condition(position) });
      expect(inspected(database, schema), positionName(position)).toEqual(["reference_refused", positionName(position), 0]);
    }
    for (const position of positions(schema, "refused_json", "live_json")) {
      const documents = [JSON.stringify({ deep: [{ projectId: OLD }] }), `{"knowledge\\u0050rojectId":"old\\u0020one"}`];
      if (position.disposition === "refused_json") documents.push(JSON.stringify([[OLD]]), JSON.stringify({ [OLD]: 1 }), JSON.stringify(OLD));
      for (const document of documents) {
        const database = single(schema);
        plant(database, position.table, { [position.column]: document });
        expect(inspected(database, schema), `${positionName(position)} ${document}`).toEqual(["reference_refused", positionName(position), 0]);
      }
    }
  });

  it("refuses references, JSON and import sources it cannot read exactly", () => {
    const blob = Buffer.from(OLD), damaged = Buffer.from([0x22, 0x80, 0x22]);
    for (const position of positions(schema, "project")) {
      const database = single(schema);
      plant(database, position.table, { [position.column]: blob, ...condition(position) });
      expect(inspected(database, schema), positionName(position)).toEqual(["reference_unreadable", positionName(position), 0]);
    }
    for (const position of positions(schema, "history", "refused_json")) for (const value of ["{", blob, Buffer.from("{}")]) {
      const database = single(schema);
      plant(database, position.table, { [position.column]: value });
      expect(inspected(database, schema), positionName(position)).toEqual(["json_unreadable", positionName(position), null]);
    }
    const invalid = single(schema);
    history(invalid, "kept", "thread", "record", "{}");
    invalid.prepare("UPDATE knowledge_history SET previous_json=CAST(? AS TEXT)").run(damaged);
    expect(inspected(invalid, schema)).toEqual(["json_unreadable", "knowledge_history.previous_json", null]);

    for (const source of ["", "s".repeat(161), blob]) {
      const database = single(schema);
      batch(database, OLD, "failed", source);
      expect(inspected(database, schema)).toEqual(["import_source_unreadable", null, 0]);
      const other = single(schema);
      batch(other, "kept", "failed", source);
      expect(inspected(other, schema)).toBe("accepted");
    }
  });

  it("counts, but never changes or refuses, an import into a project that was never created", () => {
    const database = single(schema);
    batch(database, "never made", "failed");
    batch(database, Buffer.from([0x80]), "staging");
    batch(database, "never-made", "failed");
    const targets = () => database.prepare("SELECT hex(CAST(target_project_id AS BLOB)) FROM knowledge_import_batches ORDER BY rowid").pluck().all(), before = targets();
    expect(repair(database, schema, ONE).unresolvedImportBatches).toBe(2);
    expect(targets()).toEqual(before);
  });
});

it("gives an installation-wide role set and a remote identity of a request no meaning they lack", () => {
  const roles = single(SUPPORTED_SCHEMA_VERSION);
  plant(roles, "role_revisions", { scope_kind: "installation", subject_id: OLD });
  expect(inspected(roles, SUPPORTED_SCHEMA_VERSION)).toBe("accepted");
  const requests = single(49);
  plant(requests, "remote_verification_requests", { project_id: OLD });
  expect(inspected(requests, 49)).toBe("accepted");
  // Every step number of the inventory is one the supported schema has.
  expect(PROJECT_ID_REPAIR_POSITIONS.every(({ since = 49 }) => since >= 49 && since <= SUPPORTED_SCHEMA_VERSION)).toBe(true);
});
