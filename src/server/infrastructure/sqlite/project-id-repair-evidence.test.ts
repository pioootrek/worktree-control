import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { exact } from "./fixtures/exact-rows";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import {
  inspectRepairEvidenceCapacity, PROJECT_ID_REPAIR_EVENTS, PROJECT_ID_REPAIR_LIMITS, PROJECT_ID_REPAIR_SETTING, readRepairEvidence, repairCommitted, RepairEvidenceError, repairMappings, repairResults, repairSources,
  writeRepairEvidence, type RepairMapping, type VerifiedRepairEvidence,
} from "./project-id-repair-evidence";
import { PROJECT_ID_REPAIR_PLAN_LIMITS } from "./project-id-repair-plan";
import { inspectSchema } from "./schema-inspection";
import { quarantineAuthority } from "./security-maintenance";
import { canonicalJson } from "./upgrade-contract";

/**
 * The repair's evidence on synthetic in-memory databases, at the released
 * schema 49 and at the supported schema with a pending marker. A fixture holds
 * the rows as they are after the rewrite, when the old IDs exist only in the
 * mapping, or before it for the preflight. The rewrite itself, the fence and
 * the backup are the coordinator's.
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
/** Renames the projects and what names them, the only rows and columns of these fixtures the repair changes. */
function rename(database: Database.Database, pairs: ReadonlyArray<readonly [string, string]>): void {
  database.pragma("foreign_keys=OFF");
  database.transaction(() => {
    for (const [table, column] of [["knowledge_import_batches", "target_project_id"], ["knowledge_import_sources", "project_id"], ["knowledge_projects", "id"]]) {
      const update = database.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?`);
      for (const [before, after] of pairs) update.run(after, before);
    }
  }).immediate();
  database.pragma("foreign_keys=ON");
}
const rewrite = (database: Database.Database, mappings = MAPPINGS) => rename(database, mappings.map(({ from, to }) => [from, to] as const));
/** The same rows before the rewrite, under the old IDs. */
function unrepaired(target = 49): Database.Database { const database = repaired(target); rename(database, MAPPINGS.map(({ from, to }) => [to, from] as const)); return database; }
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

  it("is announced by the preflight on the source, which changes nothing", () => {
    const database = unrepaired(target), before = exact(database), capacity = inspectRepairEvidenceCapacity(database, MAPPINGS);
    expect(capacity).toEqual({ mappings: 3, sources: 6, results: 3, chunks: 1 });
    expect(exact(database)).toEqual(before);
    rewrite(database);
    const { receipt } = write(database);
    expect({ mappings: receipt.mappings, sources: receipt.sources, results: receipt.results, chunks: receipt.events.last - receipt.events.first }).toEqual(capacity);
    expect(reason(() => inspectRepairEvidenceCapacity(database, MAPPINGS))).toBe("evidence_present");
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

  /** Names `schema` in the receipt and in the applied event alike, so that the two still agree. */
  const atSchema = (database: Database.Database, schema: number) => {
    const { details } = events(database).at(-1)!;
    database.prepare(`UPDATE controller_audit_events SET details_json=? WHERE ${appliedWhere}`).run(canonicalJson({ ...JSON.parse(details) as object, schema }));
    receiptWith(database, { schema });
  };
  it("refuses a consistent receipt of a schema no repair ran at as malformed, on either side of the upgrade", () => {
    const upgraded = written(64), released = written(49);
    // The control: only the schema decides, because the same edit to a writable one stays verified.
    atSchema(upgraded, 49);
    expect(verified(upgraded).receipt.schema).toBe(49);
    for (const schema of [48, ...Array.from({ length: 14 }, (_, index) => 50 + index), 65]) for (const database of [upgraded, released]) {
      atSchema(database, schema);
      expect(readRepairEvidence(database), `schema ${schema}`).toEqual({ state: "refused", reason: "receipt_malformed" });
      expect(repairCommitted(database, RUN), `schema ${schema}`).toBe(false);
    }
    for (const database of [upgraded, released]) atSchema(database, 64);
    expect(verified(upgraded).receipt.schema).toBe(64);
    expect(readRepairEvidence(released)).toEqual({ state: "refused", reason: "receipt_schema" });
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

/**
 * The stored bytes, written out. Every hash below was computed outside this
 * repository's code from the fixture's literal cells, so a change of the
 * spelling, of a digest domain or of the result columns fails here even when
 * the writer and the reader change together. Evidence is durable: such a change
 * needs a new evidence format, not new literals.
 */
describe("the stored format of repair evidence", () => {
  const INSTALLATION = "5555555555555555555555555555555555555555555555555555555555555555";
  const PAIR: readonly RepairMapping[] = [{ from: "old\u0000project", to: "nul" }, { from: "\uFEFFżółw", to: "bom" }];
  const CHUNK = '{"chunk":0,"entries":[["project","old\\u0000project","nul"],["source"," raw\\u0000source "],["source","hub"],'
    + '["result","2d7abff4eb581ea41d92ca383b9fcb185179402f303e0f56f0a80ca8bee7d68c"],["result","8c8c6cd54b8d96b9a6c7f9f18d1f767af4bd24720c56271bc4cb28ee73c758e7"],'
    + '["project","\uFEFFżółw","bom"],["source","carried"]],"format":1,"plan":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","receipt":"0f8c3a52-6d1e-4b7a-9c35-2e4d6f8a1b03"}';
  const applied = (schema: number) => '{"chunks":1,"digest":"5f53a13842da80da9e21f186426042b44d672887bfde453f7affa0a858bf156f","format":1,"installation":"5555555555555555555555555555555555555555555555555555555555555555","mappings":2,'
    + `"plan":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","receipt":"0f8c3a52-6d1e-4b7a-9c35-2e4d6f8a1b03","results":2,"schema":${schema},"sources":3}`;
  const receipt = (schema: number) => '{"at":"2026-12-29T20:00:00.000Z","digest":"5f53a13842da80da9e21f186426042b44d672887bfde453f7affa0a858bf156f","events":{"first":1001,"last":1002},"format":1,'
    + '"installation":"5555555555555555555555555555555555555555555555555555555555555555","mappings":2,"plan":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",'
    + `"receipt":"0f8c3a52-6d1e-4b7a-9c35-2e4d6f8a1b03","results":2,"schema":${schema},"sources":3}`;
  const auditRows = (schema: number) => [
    { id: 1001, event_type: "knowledge.project_id_repair_evidence", actor: "local-cli", details_json: CHUNK, created_at: "2026-12-29T20:00:00.000Z" },
    { id: 1002, event_type: "knowledge.project_ids_repair_applied", actor: "local-cli", details_json: applied(schema), created_at: "2026-12-29T20:00:00.000Z" },
  ];
  const settingRow = (schema: number) => ({ key: "project_id_repair", value_json: receipt(schema), updated_at: "2026-12-29T20:00:00.000Z" });

  /** The rewritten rows with every value fixed: the installation, the last audit ID and each cell a result digest covers. */
  function fixed(target: number): Database.Database {
    const database = empty(target);
    database.prepare("UPDATE security_checkpoint SET installation=? WHERE singleton=1").run(INSTALLATION);
    database.prepare("INSERT INTO controller_audit_events(id,event_type,actor,details_json,created_at) VALUES(1000,'fixture','fixture','{}','2026-12-29T19:00:00.000Z')").run();
    for (const id of ["nul", "bom"]) project(database, id);
    const insert = database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,expected_target_revision,
      actor_principal_id,authentication_method,status,cursor,total_items,created_at,updated_at,published_at,error) VALUES(?,?,?,'hub','/srv/fixture-hub',?,'nul','Zażółć',?,'installation','none','published',?,?,?,?,?,NULL)`);
    for (const [id, plan, commit, revision, items, at] of [
      ["batch-hub", "hub:1", "1".repeat(40), null, 0, "2026-12-29T20:00:00.000Z"],
      ["typed by hand", "hub:2", "2".repeat(40), 7, 12, "2026-12-29T20:00:01.000Z"],
    ] as const) insert.run(id, plan, "b".repeat(64), commit, revision, items, items, at, at, at);
    sourceRow(database, "row-raw", "nul", " raw\u0000source ", null);
    sourceRow(database, "row-carried", "bom", "carried", null);
    return database;
  }

  it.each([49, 64])("is written at schema %i as exactly these bytes", schema => {
    const database = fixed(schema);
    write(database, PAIR);
    expect(database.prepare("SELECT id,event_type,actor,details_json,created_at FROM controller_audit_events WHERE id>1000 ORDER BY id").all()).toEqual(auditRows(schema));
    expect(database.prepare("SELECT key,value_json,updated_at FROM controller_settings WHERE key='project_id_repair'").all()).toEqual([settingRow(schema)]);
  });

  it("is read from these bytes at 49, and stays usable through the upgrade to 64 and its origin act", () => {
    const database = fixed(49);
    for (const row of auditRows(49)) database.prepare("INSERT INTO controller_audit_events(id,event_type,actor,details_json,created_at) VALUES(@id,@event_type,@actor,@details_json,@created_at)").run(row);
    database.prepare("INSERT INTO controller_settings(key,value_json,updated_at) VALUES(@key,@value_json,@updated_at)").run(settingRow(49));
    const usable = (missingOrigins: number) => {
      const evidence = verified(database);
      expect(evidence).toMatchObject({ missingOrigins, receipt: { schema: 49, digest: "5f53a13842da80da9e21f186426042b44d672887bfde453f7affa0a858bf156f" } });
      expect([...repairMappings(database, evidence)]).toEqual([{ ...PAIR[0], completedImports: 2 }, { ...PAIR[1], completedImports: 0 }]);
      expect([...repairSources(database, evidence)]).toEqual([{ ...PAIR[0], sourceId: " raw\u0000source " }, { ...PAIR[0], sourceId: "hub" }, { ...PAIR[1], sourceId: "carried" }]);
      expect(resultIds(database, evidence)).toEqual(["batch-hub", "typed by hand"]);
      expect(repairCommitted(database, RUN)).toBe(true);
    };
    usable(3);
    upgradeSchema(database);
    usable(3);
    materialize(database);
    marker(database, "complete");
    usable(0);
    expect(stored(database)).toBe(receipt(49));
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
    ["a published source ID stored as a BLOB", "source_unreadable", 49, db => db.exec("UPDATE knowledge_import_batches SET source_id=CAST(source_id AS BLOB) WHERE id='batch-empty'")],
    ["a published source ID beyond the released length", "source_unreadable", 49, db => db.exec("UPDATE knowledge_import_batches SET source_id=printf('%500s','x') WHERE id='batch-empty'")],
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

describe("what the preflight refuses on the source", () => {
  it.each<[string, string, number, (database: Database.Database) => unknown]>([
    ["a reserved key in use", "evidence_present", 49, db => db.exec(`INSERT INTO controller_settings(key,value_json,updated_at) VALUES('${PROJECT_ID_REPAIR_SETTING}','{}','${AT}')`)],
    ["an orphaned repair event", "evidence_present", 49, db => db.exec(`INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('${PROJECT_ID_REPAIR_EVENTS.chunk}','local-cli','{}','${AT}')`)],
    ["a new ID that a project has", "new_id_present", 49, db => project(db, "nul")],
    ["a new ID that only a failed import names", "new_id_present", 49, db => batch(db, "taken", "hub", "bom", "failed")],
    ["an old ID without a project", "project_missing", 49, db => db.prepare("DELETE FROM knowledge_projects WHERE id=?").run(MAPPINGS[0].from)],
    ["an ID the mapping does not cover", "invalid_ids_remain", 49, db => project(db, "not mapped")],
    ["a published source ID stored as a BLOB", "source_unreadable", 49, db => db.exec("UPDATE knowledge_import_batches SET source_id=CAST(source_id AS BLOB) WHERE id='batch-empty'")],
    ["a source row with another project's batch", "import_link_conflict", 49, db => sourceRow(db, "crossed", "unrelated", "hub", "batch-hub")],
    ["a completed upgrade", "state_unsupported", SUPPORTED_SCHEMA_VERSION, db => marker(db, "complete")],
    ["an old project that already has an origin", "origin_conflict", SUPPORTED_SCHEMA_VERSION, db => origin(db, MAPPINGS[1].from, "hub", "another old")],
  ])("refuses %s", (_name, expected, target, change) => {
    const database = unrepaired(target);
    change(database);
    const before = exact(database);
    expect(reason(() => inspectRepairEvidenceCapacity(database, MAPPINGS))).toBe(expected);
    expect(exact(database)).toEqual(before);
  });
});

describe("the bounds of repair evidence", () => {
  const LIMITS = PROJECT_ID_REPAIR_LIMITS;

  it("takes as many mappings as the plan, and refuses one more before it reads a row", () => {
    expect(LIMITS.mappings).toBe(PROJECT_ID_REPAIR_PLAN_LIMITS.mappings);
    const database = empty(49), mappings = Array.from({ length: LIMITS.mappings + 1 }, (_, index) => { const number = String(index).padStart(5, "0"); return { from: `old ${number}`, to: `new-${number}` }; });
    expect(reason(() => inspectRepairEvidenceCapacity(database, mappings))).toBe("evidence_bounds");
    expect(reason(() => write(database, mappings))).toBe("evidence_bounds");
    // The full number passes the bound: the refusal is the first mapping's missing project.
    expect(reason(() => inspectRepairEvidenceCapacity(database, mappings.slice(0, -1)))).toBe("project_missing");
  });

  it("has room for the most entries at their widest, so no other bound hides behind the chunks", () => {
    const size = (...entry: string[]) => Buffer.byteLength(canonicalJson(entry)) + 1, widest = "\u0000".repeat(160);
    const project = size("project", widest, "a".repeat(160)), bytes = LIMITS.mappings * project + LIMITS.sources * size("source", widest) + LIMITS.results * size("result", "0".repeat(64));
    // A chunk closes on its bytes, at worst one widest entry early, or on its entries.
    const chunks = Math.ceil(bytes / (LIMITS.chunkBytes - 512 - project)) + Math.ceil((LIMITS.mappings + LIMITS.sources + LIMITS.results) / LIMITS.chunkEntries);
    expect(chunks).toBeLessThan(LIMITS.chunks);
  });

  it.each([
    ["sources", "'source '||n", "failed", { sources: LIMITS.sources, results: 0 }],
    ["results", "'hub'", "published", { sources: 1, results: LIMITS.results }],
  ] as const)("finds too many %s before the repair, and none at the bound", (kind, source, status, counts) => {
    const database = empty(49), only = [MAPPINGS[0]];
    project(database, only[0].from);
    // A temporary view stands in for the stored rows: the bound is reached without storing that many.
    const batches = (rows: number, target: string) => database.exec(`DROP VIEW IF EXISTS temp.knowledge_import_batches;
      CREATE TEMP VIEW knowledge_import_batches AS WITH RECURSIVE numbers(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM numbers WHERE n<${rows})
      SELECT 'batch '||n AS id,'${target}' AS target_project_id,${source} AS source_id,'${status}' AS status FROM numbers`);
    batches(LIMITS[kind], only[0].from);
    expect(inspectRepairEvidenceCapacity(database, only)).toEqual({ mappings: 1, ...counts, chunks: 201 });
    batches(LIMITS[kind] + 1, only[0].from);
    expect(reason(() => inspectRepairEvidenceCapacity(database, only))).toBe("evidence_bounds");
    if (kind === "sources") {
      batches(LIMITS[kind] + 1, only[0].to);
      expect(reason(() => write(database, only))).toBe("evidence_bounds");
      expect(events(database)).toEqual([]);
    }
  });

  it("splits more than 1000 projects and their sources into bounded chunks, as the preflight announced, and streams them back exactly", () => {
    const database = empty(49), number = (index: number) => String(index).padStart(4, "0");
    const mappings = Array.from({ length: 1_200 }, (_, index) => ({ from: `old ${number(index)}`, to: `new-${number(index)}` }));
    // U+0000 takes six bytes in JSON, so the byte bound closes chunks as well as the entry bound.
    const sources = ["a", "b"].map(name => name + "\u0000".repeat(120));
    database.transaction(() => { for (const { from } of mappings) { project(database, from); for (const source of sources) batch(database, `${from} ${source[0]}`, source, from, source[0] === "a" ? "published" : "failed"); } }).immediate();
    const capacity = inspectRepairEvidenceCapacity(database, mappings);
    rewrite(database, mappings);
    const evidence = write(database, mappings), rows = events(database);
    expect(evidence.receipt).toMatchObject({ mappings: 1_200, sources: 2_400, results: 1_200 });
    expect(capacity).toEqual({ mappings: 1_200, sources: 2_400, results: 1_200, chunks: rows.length - 1 });
    expect(rows.length).toBeGreaterThan(10);
    expect(evidence.receipt.events.last - evidence.receipt.events.first).toBe(rows.length - 1);
    for (const row of rows) expect(Buffer.byteLength(row.details)).toBeLessThanOrEqual(LIMITS.chunkBytes);
    expect([...repairMappings(database, evidence)]).toEqual(mappings.map(mapping => ({ ...mapping, completedImports: 1 })));
    expect([...repairSources(database, evidence)]).toEqual(mappings.flatMap(mapping => sources.map(sourceId => ({ ...mapping, sourceId }))));
    expect([...repairResults(database, evidence)]).toHaveLength(1_200);
  });
});

describe("the digest of an import result", () => {
  const KIB = 1024, MIB = 1024 * KIB;
  const COLUMNS = ["id", "plan_id", "plan_hash", "source_id", "source_repository", "source_commit", "target_project_name", "expected_target_revision", "actor_principal_id",
    "authentication_method", "status", "cursor", "total_items", "created_at", "updated_at", "published_at", "error"];
  /** The recorded format, from whole cells: it is stored in evidence, so it can never change. */
  function digest(database: Database.Database, id: string): string {
    const cells = database.prepare(`SELECT ${COLUMNS.map(column => `typeof(${column}),CAST(${column} AS BLOB)`).join(",")} FROM knowledge_import_batches WHERE id=?`).raw().get(id) as unknown[];
    const hash = createHash("sha256").update("worktree-control import result 1\n");
    for (let index = 0; index < cells.length; index += 2) { const bytes = (cells[index + 1] ?? Buffer.alloc(0)) as Buffer; hash.update(`${String(cells[index])}:${bytes.length}:`).update(bytes); }
    return hash.digest("hex");
  }
  const recorded = (database: Database.Database) => events(database).filter(row => row.type === PROJECT_ID_REPAIR_EVENTS.chunk)
    .flatMap(row => (JSON.parse(row.details) as { entries: string[][] }).entries).filter(([kind]) => kind === "result").map(([, value]) => value);
  /** The most bytes of one value that any statement of `operation` hands to JavaScript. */
  function largestRead(database: Database.Database, operation: () => unknown): number {
    let largest = 0;
    const note = <T>(row: T): T => {
      for (const value of typeof row === "object" && row !== null && !Buffer.isBuffer(row) ? Object.values(row) as unknown[] : [row]) if (Buffer.isBuffer(value) || typeof value === "string") largest = Math.max(largest, Buffer.byteLength(value));
      return row;
    };
    const prepare = database.prepare.bind(database) as unknown as (sql: string) => Database.Statement;
    const spy = vi.spyOn(database, "prepare").mockImplementation(((sql: string) => {
      const statement = prepare(sql), get = statement.get.bind(statement), iterate = statement.iterate.bind(statement);
      // Own properties: the driver's prototype methods need not be writable.
      return Object.defineProperties(statement, {
        get: { value: (...values: unknown[]) => note(get(...values)) },
        iterate: { value: function* (...values: unknown[]) { for (const row of iterate(...values)) yield note(row); } },
      });
    }) as never);
    try { operation(); } finally { spy.mockRestore(); }
    return largest;
  }

  it("covers the exact bytes of cells of any size and reads the large ones in slices", () => {
    const database = repaired();
    // Around both bounds; the ID holds U+0000 and characters that a slice cuts in two.
    const id = `typed\u0000${"ż€".repeat(MIB / 2)}`;
    database.prepare("UPDATE knowledge_import_batches SET id=?,plan_id=?,source_repository=?,target_project_name=?,error=? WHERE id='typed by hand'")
      .run(id, "p".repeat(16 * KIB), "r".repeat(MIB), "n".repeat(MIB + 1), Buffer.alloc(16 * KIB + 1, 0xff));
    const expected = ["batch-hub", id, "batch-empty"].map(batchId => digest(database, batchId)).sort();
    let evidence!: VerifiedRepairEvidence;
    expect(largestRead(database, () => { evidence = write(database); })).toBe(MIB);
    expect(recorded(database)).toEqual(expected);
    expect(resultIds(database, evidence)).toEqual(["batch-hub", id, "batch-empty"]);

    // Another character of the same length, one character more, and the same bytes as another storage class.
    const change = database.prepare("UPDATE knowledge_import_batches SET id=? WHERE id=?");
    for (const other of [`${id.slice(0, -1)}₭`, `${id}x`, Buffer.from(id, "utf8")]) {
      change.run(other, id);
      expect(readRepairEvidence(database)).toEqual({ state: "refused", reason: "results_changed" });
      change.run(id, other);
    }
    expect(verified(database).receipt).toEqual(evidence.receipt);
  });

  it("does not read the large cells of a later import from another source", () => {
    const database = written();
    batch(database, "x".repeat(2 * MIB), "new-source", "nul", "published", LATER);
    let results: unknown[] = [];
    expect(largestRead(database, () => { results = [...repairResults(database, verified(database))]; })).toBeLessThanOrEqual(16 * KIB);
    expect(results).toHaveLength(3);
  });
});
