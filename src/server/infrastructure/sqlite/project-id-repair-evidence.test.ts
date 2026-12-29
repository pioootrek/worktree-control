import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { exact } from "./fixtures/exact-rows";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import {
  PROJECT_ID_REPAIR_EVENTS, PROJECT_ID_REPAIR_LIMITS, PROJECT_ID_REPAIR_SETTING, readRepairEvidence, repairCommitted, RepairEvidenceError, repairMappings, repairResults, repairSources,
  writeRepairEvidence, type RepairMapping, type VerifiedRepairEvidence,
} from "./project-id-repair-evidence";
import { inspectSchema } from "./schema-inspection";
import { quarantineAuthority } from "./security-maintenance";
import { canonicalJson } from "./upgrade-contract";

/**
 * The repair's evidence on synthetic in-memory databases, at the released
 * schema 49 and at the supported schema with a pending marker. A fixture holds
 * the rows as they are after the rewrite; the old IDs exist only in the
 * mapping. The rewrite, the fence and the backup are the coordinator's.
 */
const AT = "2026-12-29T20:00:00.000Z", LATER = "2026-12-30T08:00:00.000Z";
const RUN = "0f8c3a52-6d1e-4b7a-9c35-2e4d6f8a1b03", PLAN = "a".repeat(64), CONTEXT = { plan: PLAN, receipt: RUN, at: AT };
const REPOSITORY = "/home/operator/private-hub", FAILURE = "private failure text";
/** In byte order: whitespace only, an embedded U+0000, a leading U+FEFF. */
const MAPPINGS: readonly RepairMapping[] = [{ from: "  ", to: "blank" }, { from: "old\u0000project", to: "nul" }, { from: "\uFEFFżółw", to: "bom" }];
const RAW_SOURCE = " raw\u0000source ";
const PAIRS = [[RAW_SOURCE, "nul"], ["broken", "nul"], ["empty", "nul"], ["hub", "nul"], ["waiting", "nul"], ["carried", "bom"]]
  .map(([sourceId, to]) => ({ from: MAPPINGS.find(mapping => mapping.to === to)!.from, to, sourceId }));
const RESULTS = ["batch-hub", "typed by hand", "batch-empty"];

const databases: Database.Database[] = [], templates = new Map<number, Buffer>();
afterEach(() => { for (const database of databases.splice(0)) database.close(); });

/** A database at `target` without imports; above 49 its marker is pending, as after `auth fence establish` or `resume`. */
function empty(target: number): Database.Database {
  let template = templates.get(target);
  if (!template) {
    const source = unmanagedFixtureDatabase(":memory:");
    initializeSchema(source, true, current => { inspectSchema(current, target); }, { target });
    if (target > 49) marker(source, "pending");
    template = source.serialize();
    source.close();
    templates.set(target, template);
  }
  const database = unmanagedFixtureDatabase(template);
  databases.push(database);
  return database;
}
const marker = (database: Database.Database, state: "pending" | "complete") => database.prepare("UPDATE upgrade_marker SET state=?,plan_hash=NULL WHERE singleton=1").run(state);
const project = (database: Database.Database, id: string) => database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'P','active',1,?,?)").run(id, AT, AT);
let commits = 0;
function batch(database: Database.Database, id: string, source: string, target: string, status: "published" | "failed" | "staging" = "published", at = AT): void {
  const commit = String(++commits).padStart(40, "0");
  database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,actor_principal_id,authentication_method,status,cursor,total_items,created_at,updated_at,published_at,error)
    VALUES(?,?,?,?,?,?,?,'P','installation','none',?,0,0,?,?,?,?)`)
    .run(id, `hub:${commit}`, "b".repeat(64), source, REPOSITORY, commit, target, status, at, at, status === "published" ? at : null, status === "failed" ? FAILURE : null);
}
function sourceRow(database: Database.Database, id: string, projectId: string, source: string, batchId: string | null): void {
  database.prepare(`INSERT INTO knowledge_import_sources(id,project_id,batch_id,source_id,source_repository,source_commit,source_path,source_sha256,mapping_version,created_at)
    VALUES(?,?,?,?,?,?,?,?,2,?)`).run(id, projectId, batchId, source, REPOSITORY, "c".repeat(40), `${id}.json`, "d".repeat(64), AT);
}
const origin = (database: Database.Database, projectId: string, source: string, derivation: string) =>
  database.prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) VALUES(?,?,?)").run(projectId, source, derivation);

/** The rows after a rewrite: every batch status, a source row of a batch, transferred ones without a batch, and an unrelated project. */
function repaired(target = 49): Database.Database {
  const database = empty(target);
  for (const id of ["blank", "nul", "bom", "unrelated"]) project(database, id);
  batch(database, "batch-hub", "hub", "nul");
  batch(database, "typed by hand", "hub", "nul", "published", "2026-12-29T20:00:01.000Z");
  batch(database, "batch-empty", "empty", "nul", "published", "2026-12-29T20:00:02.000Z");
  batch(database, "batch-broken", "broken", "nul", "failed");
  batch(database, "batch-waiting", "waiting", "nul", "staging");
  batch(database, "batch-unrelated", "unrelated-source", "unrelated");
  sourceRow(database, "row-hub", "nul", "hub", "batch-hub");
  sourceRow(database, "row-raw", "nul", RAW_SOURCE, null);
  sourceRow(database, "row-carried", "bom", "carried", null);
  return database;
}
const write = (database: Database.Database, mappings = MAPPINGS, context = CONTEXT) => database.transaction(() => writeRepairEvidence(database, context, mappings)).immediate();
function written(target = 49): Database.Database { const database = repaired(target); write(database); return database; }
function verified(database: Database.Database): VerifiedRepairEvidence {
  const evidence = readRepairEvidence(database);
  if (evidence.state !== "verified") throw new Error(`Expected verified evidence: ${JSON.stringify(evidence)}`);
  return evidence;
}
const reason = (operation: () => unknown) => { try { operation(); } catch (error) { if (error instanceof RepairEvidenceError) return error.reason; throw error; } return "accepted"; };
const events = (database: Database.Database) => database.prepare("SELECT id,event_type type,actor,details_json details,created_at at FROM controller_audit_events WHERE event_type IN (?,?) ORDER BY id")
  .all(PROJECT_ID_REPAIR_EVENTS.chunk, PROJECT_ID_REPAIR_EVENTS.applied) as Array<{ id: number; type: string; actor: string; details: string; at: string }>;
const stored = (database: Database.Database) => database.prepare("SELECT value_json FROM controller_settings WHERE key=?").pluck().get(PROJECT_ID_REPAIR_SETTING) as string;
const resultIds = (database: Database.Database, evidence = verified(database)) =>
  [...repairResults(database, evidence)].map(({ rowid }) => database.prepare("SELECT id FROM knowledge_import_batches WHERE rowid=?").pluck().get(rowid));
/** What the upgrade's act does: it writes while it iterates. */
const materialize = (database: Database.Database) => database.transaction(() => { for (const { from, to, sourceId } of repairSources(database, verified(database))) origin(database, to, sourceId, from); }).immediate();
const upgradeSchema = (database: Database.Database) => initializeSchema(database, false, current => { inspectSchema(current); });

describe.each([49, SUPPORTED_SCHEMA_VERSION])("repair evidence written at schema %i", target => {
  it("records the exact mappings, the sources of every batch status and source row, and the published results", () => {
    const database = repaired(target);
    expect(readRepairEvidence(database)).toEqual({ state: "absent" });
    const before = exact(database), evidence = write(database), after = exact(database);
    // Only the settings, the audit events and what counts them change; no import origin is written.
    expect(Object.keys(after).filter(table => JSON.stringify(after[table]) !== JSON.stringify(before[table])).sort())
      .toEqual(["controller_audit_events", "controller_settings", "security_checkpoint", "sqlite_sequence"]);

    expect(evidence).toMatchObject({ state: "verified", missingOrigins: 6, receipt: { format: 1, plan: PLAN, receipt: RUN, schema: target, mappings: 3, sources: 6, results: 3, at: AT,
      installation: database.prepare("SELECT installation FROM security_checkpoint").pluck().get() } });
    expect([...repairMappings(database, evidence)]).toEqual([{ ...MAPPINGS[0], completedImports: 0 }, { ...MAPPINGS[1], completedImports: 3 }, { ...MAPPINGS[2], completedImports: 0 }]);
    expect([...repairSources(database, evidence)]).toEqual(PAIRS);
    expect(resultIds(database, evidence)).toEqual(RESULTS);
  });

  it("stores one canonical receipt over a contiguous event range that ends with the applied event, and no path, error or batch ID", () => {
    const database = written(target), { receipt } = verified(database), rows = events(database);
    expect(stored(database)).toBe(canonicalJson(receipt));
    expect(rows.map(row => [row.type, row.actor, row.at])).toEqual([[PROJECT_ID_REPAIR_EVENTS.chunk, "local-cli", AT], [PROJECT_ID_REPAIR_EVENTS.applied, "local-cli", AT]]);
    expect(receipt.events).toEqual({ first: rows[0].id, last: rows[1].id });
    expect(rows[1].details).toBe(canonicalJson({ format: 1, plan: PLAN, receipt: RUN, installation: receipt.installation, schema: target, mappings: 3, sources: 6, results: 3, chunks: 1, digest: receipt.digest }));
    expect(receipt.digest).toBe(createHash("sha256").update(`worktree-control project-id-repair 1\n${createHash("sha256").update(rows[0].details).digest("hex")}`).digest("hex"));
    const text = [stored(database), ...rows.map(row => row.details)].join("\n");
    for (const secret of [REPOSITORY, FAILURE, "batch-hub", "typed by hand"]) expect(text).not.toContain(secret);
    expect(text).not.toContain("\u0000");
  });

  it("answers an exact retry from the stored evidence alone and changes nothing", () => {
    const database = written(target), before = exact(database);
    expect(verified(database).receipt.plan).toBe(PLAN);
    expect(verified(database)).toEqual(verified(database));
    expect([repairCommitted(database, RUN), repairCommitted(database, RUN.replace("0", "1"))]).toEqual([true, false]);
    expect(reason(() => write(database))).toBe("evidence_present");
    expect(exact(database)).toEqual(before);
  });

  it("leaves no evidence when the transaction rolls back", () => {
    const database = repaired(target), before = exact(database);
    expect(() => database.transaction(() => { writeRepairEvidence(database, CONTEXT, MAPPINGS); throw new Error("interrupted"); }).immediate()).toThrow("interrupted");
    expect(exact(database)).toEqual(before);
    expect([readRepairEvidence(database), repairCommitted(database, RUN)]).toEqual([{ state: "absent" }, false]);
  });
});

describe("repair evidence through the upgrade and a restore", () => {
  it("survives the structural steps from 49, allows missing origins only while the marker is pending, and lets the act write as it iterates", () => {
    const database = written();
    upgradeSchema(database);
    expect(verified(database)).toMatchObject({ missingOrigins: 6, receipt: { schema: 49 } });
    expect(resultIds(database)).toEqual(RESULTS);
    marker(database, "complete");
    expect(readRepairEvidence(database)).toEqual({ state: "refused", reason: "origins_missing" });
    marker(database, "pending");
    materialize(database);
    expect(database.prepare("SELECT count(*) FROM knowledge_import_origins").pluck().get()).toBe(6);
    marker(database, "complete");
    expect(verified(database)).toMatchObject({ missingOrigins: 0 });
    expect([...repairSources(database, verified(database))]).toEqual(PAIRS);
  });

  /** After the upgrade; `state` complete, or pending as after the restore of a later backup and `auth fence resume`. */
  const upgraded = (state: "complete" | "pending" = "complete") => { const database = written(SUPPORTED_SCHEMA_VERSION); materialize(database); marker(database, state); return database; };

  it.each(["complete", "pending"] as const)("keeps later unrelated imports and transferred origins apart from the recorded ones (marker %s)", state => {
    const database = upgraded(state);
    batch(database, "later-1", "new-source", "nul", "published", LATER);
    batch(database, "later-2", "new-source", "nul", "published", LATER);
    sourceRow(database, "row-later", "nul", "new-source", "later-2");
    batch(database, "later-blank", "new-source", "blank", "published", LATER);
    origin(database, "nul", "transferred", MAPPINGS[1].from);
    // A project without a recorded source takes an origin of another installation's old ID.
    origin(database, "blank", "transferred", "another old");
    origin(database, "unrelated", "transferred", "third old");
    const evidence = verified(database);
    expect(evidence.missingOrigins).toBe(0);
    expect(resultIds(database, evidence)).toEqual(RESULTS);
    expect([...repairSources(database, evidence)]).toEqual(PAIRS);
  });

  it("refuses a contradicting origin and a later publication of a recorded source", () => {
    const other = upgraded("pending");
    other.prepare("UPDATE knowledge_import_origins SET derivation_project_id='another old' WHERE source_id='hub'").run();
    expect(readRepairEvidence(other)).toEqual({ state: "refused", reason: "origin_conflict" });
    const partial = upgraded("pending");
    partial.prepare("DELETE FROM knowledge_import_origins WHERE source_id='hub'").run();
    expect(verified(partial).missingOrigins).toBe(1);
    const duplicate = upgraded();
    batch(duplicate, "duplicate", "hub", "nul", "published", LATER);
    expect(readRepairEvidence(duplicate)).toEqual({ state: "refused", reason: "import_conflict" });
  });

  it("is untouched by the quarantine of auth fence resume, with the origins", () => {
    const database = upgraded("pending"), before = verified(database), rows = exact(database).knowledge_import_origins;
    initializeSchema(database, false, current => { inspectSchema(current); }, { acts: current => { quarantineAuthority(current, "resume-receipt", "token"); } });
    expect(verified(database)).toEqual(before);
    expect(exact(database).knowledge_import_origins).toEqual(rows);
  });

  it("does not hinder the structural steps when the receipt is malformed", () => {
    const database = written();
    database.prepare("UPDATE controller_settings SET value_json='{' WHERE key=?").run(PROJECT_ID_REPAIR_SETTING);
    upgradeSchema(database);
    expect(database.prepare("SELECT count(*) FROM knowledge_import_origins").pluck().get()).toBe(0);
    expect(readRepairEvidence(database)).toEqual({ state: "refused", reason: "receipt_malformed" });
  });
});

describe("refused repair evidence", () => {
  const receiptWith = (database: Database.Database, change: object) => database.prepare("UPDATE controller_settings SET value_json=? WHERE key=?")
    .run(canonicalJson({ ...JSON.parse(stored(database)) as object, ...change }), PROJECT_ID_REPAIR_SETTING);
  const eventWhere = `event_type='${PROJECT_ID_REPAIR_EVENTS.chunk}'`, appliedWhere = `event_type='${PROJECT_ID_REPAIR_EVENTS.applied}'`, setting = `key='${PROJECT_ID_REPAIR_SETTING}'`;
  it.each<[string, string, (database: Database.Database) => unknown]>([
    ["events without the receipt", "receipt_missing", db => db.exec(`DELETE FROM controller_settings WHERE ${setting}`)],
    ["a receipt in another spelling", "receipt_malformed", db => db.exec(`UPDATE controller_settings SET value_json=value_json||' ' WHERE ${setting}`)],
    ["a receipt stored as a BLOB", "receipt_malformed", db => db.exec(`UPDATE controller_settings SET value_json=CAST(value_json AS BLOB) WHERE ${setting}`)],
    ["a receipt beyond its bound", "receipt_malformed", db => db.exec(`UPDATE controller_settings SET value_json=printf('%5000s',value_json) WHERE ${setting}`)],
    ["a receipt with an unknown field", "receipt_malformed", db => receiptWith(db, { trusted: true })],
    ["a receipt with another row time", "receipt_malformed", db => db.exec(`UPDATE controller_settings SET updated_at='${LATER}' WHERE ${setting}`)],
    ["a receipt with counts beyond the bounds", "receipt_malformed", db => receiptWith(db, { sources: PROJECT_ID_REPAIR_LIMITS.sources + 1 })],
    ["a receipt of another installation", "receipt_foreign", db => db.exec(`UPDATE security_checkpoint SET installation='${"e".repeat(64)}'`)],
    ["a receipt of a later schema", "receipt_schema", db => receiptWith(db, { schema: SUPPORTED_SCHEMA_VERSION })],
    ["a receipt with another digest", "applied_event_mismatch", db => receiptWith(db, { digest: "f".repeat(64) })],
    ["a receipt with another plan", "applied_event_mismatch", db => receiptWith(db, { plan: "f".repeat(64) })],
    ["no applied event", "events_mismatch", db => db.exec(`DELETE FROM controller_audit_events WHERE ${appliedWhere}`)],
    ["an altered applied event", "applied_event_mismatch", db => db.exec(`UPDATE controller_audit_events SET actor='other' WHERE ${appliedWhere}`)],
    ["a missing chunk", "events_mismatch", db => db.exec(`DELETE FROM controller_audit_events WHERE ${eventWhere}`)],
    ["another repair event", "events_mismatch", db => db.exec(`INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('${PROJECT_ID_REPAIR_EVENTS.applied}','local-cli','{}','${AT}')`)],
    ["an altered chunk", "evidence_damaged", db => db.exec(`UPDATE controller_audit_events SET details_json=replace(details_json,'"hub"','"hug"') WHERE ${eventWhere}`)],
    ["a chunk with another time", "evidence_damaged", db => db.exec(`UPDATE controller_audit_events SET created_at='${LATER}' WHERE ${eventWhere}`)],
    ["an old ID that is back", "old_id_present", db => project(db, MAPPINGS[1].from)],
    ["another ID outside the grammar", "invalid_ids_remain", db => project(db, "still invalid")],
    ["a missing new project", "project_missing", db => db.exec("DELETE FROM knowledge_projects WHERE id='blank'")],
    ["a missing recorded source", "sources_changed", db => db.exec("DELETE FROM knowledge_import_batches WHERE id='batch-waiting'")],
    ["a changed recorded result", "results_changed", db => db.exec("UPDATE knowledge_import_batches SET source_repository='elsewhere' WHERE id='batch-hub'")],
    ["a recorded result of another project", "results_changed", db => db.exec("UPDATE knowledge_import_batches SET target_project_id='unrelated' WHERE id='typed by hand'")],
    ["a source row that names another source than its batch", "import_link_conflict", db => db.exec("UPDATE knowledge_import_sources SET source_id='other' WHERE id='row-hub'")],
    ["a source ID that is not valid text", "source_unreadable", db => db.exec("UPDATE knowledge_import_sources SET source_id=CAST(X'FF' AS TEXT) WHERE id='row-raw'")],
  ])("refuses %s, and never calls it absent", (_name, expected, change) => {
    const database = written();
    change(database);
    expect(readRepairEvidence(database)).toEqual({ state: "refused", reason: expected });
  });

  it("gives the iterators no other evidence than the verified object, on its connection, and no chunk that changed since", () => {
    const database = written(), evidence = verified(database), other = written();
    for (const iterate of [repairMappings, repairSources, repairResults]) {
      expect(reason(() => [...iterate(database, { ...evidence })])).toBe("evidence_unverified");
      expect(reason(() => [...iterate(other, evidence)])).toBe("evidence_unverified");
    }
    database.exec("UPDATE knowledge_import_batches SET target_project_name='Q' WHERE id='batch-hub'");
    expect(reason(() => [...repairResults(database, evidence)])).toBe("results_changed");
    database.exec(`UPDATE controller_audit_events SET details_json=replace(details_json,'"hub"','"hug"') WHERE ${eventWhere}`);
    expect(reason(() => [...repairSources(database, evidence)])).toBe("evidence_damaged");
  });
});

describe("what the evidence writer refuses", () => {
  const only = (from: unknown, to: unknown) => [{ from, to }] as unknown as RepairMapping[];
  it.each<[string, string, readonly RepairMapping[], object?]>([
    ["no mapping", "mappings_invalid", []],
    ["an unsorted list", "mappings_invalid", [...MAPPINGS].reverse()],
    ["a repeated old ID", "mappings_invalid", [MAPPINGS[0], { ...MAPPINGS[0], to: "nul" }]],
    ["a repeated new ID", "mappings_invalid", [MAPPINGS[0], { ...MAPPINGS[1], to: "blank" }]],
    ["an old ID inside the grammar", "mappings_invalid", only("conforming", "nul")],
    ["a new ID outside the grammar", "mappings_invalid", only("  ", "not valid")],
    ["an empty old ID", "mappings_invalid", only("", "nul")],
    ["an old ID beyond the released length", "mappings_invalid", only("ż".repeat(161), "nul")],
    ["a lone surrogate", "mappings_invalid", only("old \ud800", "nul")],
    ["a new ID without a project", "project_missing", only("  ", "nowhere")],
    ["a plan that is no hash", "context_invalid", MAPPINGS, { plan: "plan" }],
    ["a receipt that is no UUID", "context_invalid", MAPPINGS, { receipt: "run" }],
    ["a time in another spelling", "context_invalid", MAPPINGS, { at: "2026-12-29T20:00:00Z" }],
    ["an unknown context field", "context_invalid", MAPPINGS, { note: "x" }],
  ])("refuses %s and leaves nothing after the rollback", (_name, expected, mappings, context = {}) => {
    const database = repaired(), before = exact(database);
    expect(reason(() => write(database, mappings, { ...CONTEXT, ...context }))).toBe(expected);
    expect(exact(database)).toEqual(before);
  });

  it.each<[string, string, number, (database: Database.Database) => unknown]>([
    ["an old ID that was not rewritten", "old_id_present", 49, db => project(db, MAPPINGS[0].from)],
    ["an old batch target that was not rewritten", "old_id_present", 49, db => batch(db, "forgotten", "hub", MAPPINGS[0].from, "failed")],
    ["an ID the mapping does not cover", "invalid_ids_remain", 49, db => project(db, "not mapped")],
    ["a source ID that is not valid text", "source_unreadable", 49, db => db.exec("UPDATE knowledge_import_batches SET source_id=CAST(X'FF' AS TEXT) WHERE id='batch-broken'")],
    ["a source row with another project's batch", "import_link_conflict", 49, db => sourceRow(db, "crossed", "unrelated", "hub", "batch-hub")],
    ["a reserved key in use", "evidence_present", 49, db => db.exec(`INSERT INTO controller_settings(key,value_json,updated_at) VALUES('${PROJECT_ID_REPAIR_SETTING}','{}','${AT}')`)],
    ["an orphaned repair event", "evidence_present", 49, db => db.exec(`INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('${PROJECT_ID_REPAIR_EVENTS.chunk}','local-cli','{}','${AT}')`)],
    ["a completed upgrade", "state_unsupported", SUPPORTED_SCHEMA_VERSION, db => marker(db, "complete")],
    ["a new project that already has an origin", "origin_conflict", SUPPORTED_SCHEMA_VERSION, db => origin(db, "nul", "hub", MAPPINGS[1].from)],
  ])("refuses %s", (_name, expected, target, change) => {
    const database = repaired(target);
    change(database);
    const before = exact(database);
    expect(reason(() => write(database))).toBe(expected);
    expect(exact(database)).toEqual(before);
  });

  it("needs the caller's open transaction", () => {
    const database = repaired(), before = exact(database);
    expect(reason(() => writeRepairEvidence(database, CONTEXT, MAPPINGS))).toBe("transaction_required");
    expect(exact(database)).toEqual(before);
  });
});

describe("the bounds of repair evidence", () => {
  it("splits more than 1000 projects and their sources into bounded chunks and streams them back exactly", () => {
    const database = empty(49), number = (index: number) => String(index).padStart(4, "0");
    const mappings = Array.from({ length: 1_200 }, (_, index) => ({ from: `old ${number(index)}`, to: `new-${number(index)}` }));
    // U+0000 takes six bytes in JSON, so the byte bound closes chunks as well as the entry bound.
    const sources = ["a", "b"].map(name => name + "\u0000".repeat(120));
    database.transaction(() => { for (const { to } of mappings) { project(database, to); for (const source of sources) batch(database, `${to} ${source[0]}`, source, to, source[0] === "a" ? "published" : "failed"); } }).immediate();
    const evidence = write(database, mappings), rows = events(database);
    expect(evidence.receipt).toMatchObject({ mappings: 1_200, sources: 2_400, results: 1_200 });
    expect(rows.length).toBeGreaterThan(10);
    expect(evidence.receipt.events.last - evidence.receipt.events.first).toBe(rows.length - 1);
    for (const row of rows) expect(Buffer.byteLength(row.details)).toBeLessThanOrEqual(PROJECT_ID_REPAIR_LIMITS.chunkBytes);
    expect([...repairMappings(database, evidence)]).toEqual(mappings.map(mapping => ({ ...mapping, completedImports: 1 })));
    expect([...repairSources(database, evidence)]).toEqual(mappings.flatMap(mapping => sources.map(sourceId => ({ ...mapping, sourceId }))));
    expect([...repairResults(database, evidence)]).toHaveLength(1_200);
  });
});
