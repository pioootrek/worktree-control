// test-tier: heavy (file fixtures and full upgrade cycles)
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createControllerBackup } from "../../controller-backup";
import { acknowledgeRecoveredBackupHandoff, preflightSecurityRecoveryHandoff } from "../../modules/backups";
import { resolveAppPaths, type AppPaths } from "../../paths";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { exact } from "./fixtures/exact-rows";
import { createFencedAt49 } from "./fixtures/released-schema";
import { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { initializeSchema } from "./migrations";
import {
  PROJECT_ID_REPAIR_EVENTS, PROJECT_ID_REPAIR_SETTING, readRepairEvidence, writeRepairEvidence, type RepairMapping,
} from "./project-id-repair-evidence";
import { RECORD_IMPORT_ORIGINS, REPAIR_ORIGIN_ACT_DOMAIN, requireRepairEvidence } from "./project-id-repair-upgrade-acts";
import { inspectSchema } from "./schema-inspection";
import { SecurityFence, securityFenceRoot } from "./security-fence";
import { maintainSqliteSecurityFence } from "./security-maintenance";
import { SqliteStateStore } from "./sqlite-state-store";
import { applySqliteUpgrade, inspectSqliteUpgrade, type UpgradeBackup } from "./upgrade-maintenance";
import {
  executeUpgradeActs, normaliseUpgradeDecisions, parseUpgradePlan, proposeUpgrade, structuralSteps, upgradePlanHash, upgradePlanPath, validateUpgradeProposal, type UpgradeActDomain, type UpgradePlan,
} from "./upgrade-plan";

/**
 * The upgrade's act that records the import origins of an offline project ID
 * repair: first alone, in the schema transaction of in-memory databases, then
 * through `upgrade inspect` and `apply` on fenced files. Both supported shapes:
 * the released schema 49 and the supported schema with a pending marker.
 *
 * Synthetic data only. A fixture holds the rows as the repair leaves them and
 * the evidence its writer stores; the rewrite and its command are not here.
 */
const CYCLE = 60_000;
const SHAPES = [49, SUPPORTED_SCHEMA_VERSION] as const;
const AT = "2026-12-29T20:00:00.000Z", LATER = "2026-12-30T08:00:00.000Z";
const RUN = "0f8c3a52-6d1e-4b7a-9c35-2e4d6f8a1b03", CONTEXT = { plan: "a".repeat(64), receipt: RUN, at: AT };
/** In byte order: padded, with an embedded U+0000, with a leading U+FEFF. The first one never imported. */
const MAPPINGS: readonly RepairMapping[] = [{ from: " padded old ", to: "never-imported" }, { from: "old\u0000project", to: "imported" }, { from: "\uFEFFżółw", to: "transferred" }];
const RAW_SOURCE = " raw\u0000source ";
/** Every recorded source: of a published, a failed and a staging batch, and of a source row without a batch. */
const ORIGINS = [
  { project_id: "imported", source_id: RAW_SOURCE, derivation_project_id: MAPPINGS[1].from },
  { project_id: "imported", source_id: "broken-source", derivation_project_id: MAPPINGS[1].from },
  { project_id: "imported", source_id: "hub-source", derivation_project_id: MAPPINGS[1].from },
  { project_id: "imported", source_id: "waiting-source", derivation_project_id: MAPPINGS[1].from },
  { project_id: "transferred", source_id: "carried-source", derivation_project_id: MAPPINGS[2].from },
];

const roots: string[] = [], databases: Database.Database[] = [], templates = new Map<number, Buffer>();
afterEach(() => {
  vi.restoreAllMocks();
  for (const database of databases.splice(0)) database.close();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const project = (database: Database.Database, id: string) => database.prepare("INSERT INTO knowledge_projects(id,name,status,revision,created_at,updated_at) VALUES(?,'P','active',1,?,?)").run(id, AT, AT);
let commits = 0;
function batch(database: Database.Database, id: string, source: string, target: string, status: "published" | "failed" | "staging" = "published", at = AT): void {
  const commit = String(++commits).padStart(40, "0");
  database.prepare(`INSERT INTO knowledge_import_batches(id,plan_id,plan_hash,source_id,source_repository,source_commit,target_project_id,target_project_name,actor_principal_id,authentication_method,status,cursor,total_items,created_at,updated_at,published_at,error)
    VALUES(?,?,?,?,'synthetic-hub',?,?,'P','installation','none',?,0,0,?,?,?,?)`)
    .run(id, `hub:${commit}`, "b".repeat(64), source, commit, target, status, at, at, status === "published" ? at : null, status === "failed" ? "synthetic failure" : null);
}
function sourceRow(database: Database.Database, id: string, projectId: string, source: string, batchId: string | null): void {
  database.prepare(`INSERT INTO knowledge_import_sources(id,project_id,batch_id,source_id,source_repository,source_commit,source_path,source_sha256,mapping_version,created_at)
    VALUES(?,?,?,?,'synthetic-hub',?,?,?,2,?)`).run(id, projectId, batchId, source, "c".repeat(40), `${id}.json`, "d".repeat(64), AT);
}
const origin = (database: Database.Database, projectId: string, source: string, derivation: string) =>
  database.prepare("INSERT INTO knowledge_import_origins(project_id,source_id,derivation_project_id) VALUES(?,?,?)").run(projectId, source, derivation);
const origins = (database: Database.Database) => database.prepare("SELECT project_id,source_id,derivation_project_id FROM knowledge_import_origins ORDER BY project_id,source_id").all();
/** The imports as they are after a repair, and one of a project that was never repaired. */
function imports(database: Database.Database): void {
  for (const id of ["never-imported", "imported", "transferred", "unrelated"]) project(database, id);
  batch(database, "batch-hub", "hub-source", "imported");
  batch(database, "batch-broken", "broken-source", "imported", "failed");
  batch(database, "batch-waiting", "waiting-source", "imported", "staging");
  batch(database, "batch-unrelated", "unrelated-source", "unrelated");
  sourceRow(database, "row-hub", "imported", "hub-source", "batch-hub");
  sourceRow(database, "row-raw", "imported", RAW_SOURCE, null);
  sourceRow(database, "row-carried", "transferred", "carried-source", null);
  sourceRow(database, "row-unrelated", "unrelated", "unrelated-source", "batch-unrelated");
}
function repair(database: Database.Database): void {
  imports(database);
  database.transaction(() => writeRepairEvidence(database, CONTEXT, MAPPINGS)).immediate();
}
const refusalOf = (operation: () => unknown) => { try { operation(); } catch (error) { return error as Refusal; } throw new Error("expected a refusal"); };
interface Refusal { code?: string; message: string; nextStep?: string; committed?: boolean; state?: string; details?: { findings: Array<{ table: string; id: string; problem: string }> } }
const evidenceFinding = (reason: string) => ({ table: "controller_settings", id: PROJECT_ID_REPAIR_SETTING, problem: `the evidence of the project ID repair was refused (${reason})` });
/** No part of an old project ID or of a recorded source ID, raw or as JSON escapes it. */
function expectNoStoredId(text: string): void {
  for (const id of [...MAPPINGS.map(mapping => mapping.from), ...ORIGINS.map(row => row.source_id)]) {
    expect(text).not.toContain(id);
    expect(text).not.toContain(JSON.stringify(id).slice(1, -1));
  }
}

describe.each(SHAPES)("the origin act in the schema transaction, from schema %i", shape => {
  const DOMAINS = [REPAIR_ORIGIN_ACT_DOMAIN] as unknown as ReadonlyArray<UpgradeActDomain>, TARGET = SUPPORTED_SCHEMA_VERSION;
  function memory(): Database.Database {
    let template = templates.get(shape);
    if (!template) {
      const source = unmanagedFixtureDatabase(":memory:");
      initializeSchema(source, true, current => { inspectSchema(current, shape); }, { target: shape });
      if (shape > 49) marker(source, "pending");
      template = source.serialize();
      source.close();
      templates.set(shape, template);
    }
    const database = unmanagedFixtureDatabase(template);
    databases.push(database);
    return database;
  }
  const marker = (database: Database.Database, state: "pending" | "complete") => database.prepare("UPDATE upgrade_marker SET state=?,plan_hash=NULL WHERE singleton=1").run(state);
  const repaired = (change?: (database: Database.Database) => unknown) => { const database = memory(); repair(database); change?.(database); return database; };
  function planned(database: Database.Database): UpgradePlan {
    const decisions = normaliseUpgradeDecisions(undefined, TARGET, DOMAINS);
    return parseUpgradePlan({ kind: "worktree-control/upgrade-plan", format: 2, binding: "a".repeat(64), installation: "b".repeat(64), base: "c".repeat(64), source: shape, target: TARGET,
      steps: structuralSteps(shape, TARGET), decisions, ...proposeUpgrade(database, { schemaVersion: shape, source: shape, target: TARGET }, decisions, null, true, DOMAINS) }, DOMAINS);
  }
  const context = { source: shape, target: TARGET, planHash: "e".repeat(64), receipt: randomUUID(), at: LATER };
  /** The upgrade's own transaction, with this domain alone and the marker left pending. */
  const upgrade = (database: Database.Database, plan: UpgradePlan, before?: (database: Database.Database) => unknown) =>
    initializeSchema(database, false, current => { inspectSchema(current); }, { acts: current => {
      validateUpgradeProposal(current, plan, TARGET, DOMAINS);
      before?.(current);
      executeUpgradeActs(current, plan, context, DOMAINS);
    } });

  it("proposes one act that names the evidence, the same at the source and at the target, and no old project ID or source ID", () => {
    const database = repaired(), before = exact(database), plan = planned(database), { receipt } = requireRepairEvidence(database)!;
    expect(plan.acts).toEqual([{ kind: RECORD_IMPORT_ORIGINS, payload: { receipt: RUN, digest: receipt.digest, mappings: 3, sources: 5 } }]);
    expect(plan.review).toEqual({ importOrigins: { repair: "verified", mappings: 3, sources: 5 } });
    expectNoStoredId(JSON.stringify(plan));
    // Reading and proposing write nothing, and a second proposal is the same plan.
    expect(upgradePlanHash(planned(database))).toBe(upgradePlanHash(plan));
    expect(exact(database)).toEqual(before);
    expect(() => validateUpgradeProposal(database, plan, shape, DOMAINS)).not.toThrow();
    upgrade(database, plan);
    expect(() => validateUpgradeProposal(database, plan, TARGET, DOMAINS)).not.toThrow();
  });

  it("records exactly the evidence's sources and changes no other row, and running it again adds nothing", () => {
    const database = repaired(), plan = planned(database), before = exact(database);
    upgrade(database, plan);
    expect(origins(database)).toEqual(ORIGINS);
    const after = exact(database);
    for (const table of ["knowledge_projects", "knowledge_import_sources", "controller_settings", "controller_audit_events"]) expect(after[table], table).toEqual(before[table]);
    expect(after.knowledge_import_batches["1"]).toEqual(before.knowledge_import_batches["1"]);
    expect(requireRepairEvidence(database)).toMatchObject({ state: "verified", missingOrigins: 0 });
    marker(database, "complete");
    expect(requireRepairEvidence(database)).toMatchObject({ missingOrigins: 0 });

    marker(database, "pending");
    const once = exact(database);
    database.transaction(() => executeUpgradeActs(database, plan, context, DOMAINS)).immediate();
    expect(exact(database)).toEqual(once);
  });

  it("does nothing without a repair: no act, no line and no origin, whatever was imported", () => {
    const database = memory();
    imports(database);
    expect(requireRepairEvidence(database)).toBeNull();
    const plan = planned(database);
    expect([plan.acts, plan.review]).toEqual([[], { importOrigins: { repair: "absent" } }]);
    upgrade(database, plan);
    expect(origins(database)).toEqual([]);
  });

  it("records nothing for a repair of projects that never imported", () => {
    const database = memory();
    project(database, "never-imported");
    database.transaction(() => writeRepairEvidence(database, CONTEXT, MAPPINGS.slice(0, 1))).immediate();
    const plan = planned(database);
    expect(plan.review).toEqual({ importOrigins: { repair: "verified", mappings: 1, sources: 0 } });
    upgrade(database, plan);
    expect(origins(database)).toEqual([]);
    expect(requireRepairEvidence(database)).toMatchObject({ missingOrigins: 0 });
  });

  const events = `event_type='${PROJECT_ID_REPAIR_EVENTS.chunk}'`, applied = `event_type='${PROJECT_ID_REPAIR_EVENTS.applied}'`, setting = `key='${PROJECT_ID_REPAIR_SETTING}'`;
  it.each<[string, string, (database: Database.Database) => unknown]>([
    ["repair events without the receipt", "receipt_missing", db => db.exec(`DELETE FROM controller_settings WHERE ${setting}`)],
    ["a malformed receipt", "receipt_malformed", db => db.exec(`UPDATE controller_settings SET value_json='{' WHERE ${setting}`)],
    ["the receipt of another installation", "receipt_foreign", db => db.exec(`UPDATE security_checkpoint SET installation='${"e".repeat(64)}'`)],
    ["no applied event", "events_mismatch", db => db.exec(`DELETE FROM controller_audit_events WHERE ${applied}`)],
    ["a missing chunk", "events_mismatch", db => db.exec(`DELETE FROM controller_audit_events WHERE ${events}`)],
    ["an altered chunk", "evidence_damaged", db => db.exec(`UPDATE controller_audit_events SET details_json=replace(details_json,'hub-source','hug-source') WHERE ${events}`)],
    ["a missing recorded source", "sources_changed", db => db.exec("DELETE FROM knowledge_import_batches WHERE id='batch-waiting'")],
    ["a changed recorded result", "results_changed", db => db.exec("UPDATE knowledge_import_batches SET source_repository='elsewhere' WHERE id='batch-hub'")],
    ["a later publication of a recorded source", "import_conflict", db => batch(db, "duplicate", "hub-source", "imported", "published", LATER)],
  ])("refuses %s before any act, with the fixed category alone", (_name, reason, change) => {
    const database = repaired(), genuine = planned(database);
    change(database);
    const before = exact(database);
    for (const operation of [() => requireRepairEvidence(database), () => planned(database)]) {
      const refused = refusalOf(operation);
      expect(refused).toMatchObject({ code: "upgrade_project_repair_evidence", nextStep: "none", committed: false, details: { findings: [evidenceFinding(reason)], count: 1 } });
      expectNoStoredId(JSON.stringify([refused.message, refused.details]));
    }
    // A plan of the undamaged database does not carry the upgrade past it.
    for (const operation of [() => validateUpgradeProposal(database, genuine, shape, DOMAINS), () => upgrade(database, genuine)]) {
      expect(refusalOf(operation)).toMatchObject({ code: "upgrade_plan_unproposed", details: { findings: [evidenceFinding(reason)] } });
    }
    expect(exact(database)).toEqual(before);
  });

  it("refuses a plan whose act or review was dropped or altered", () => {
    const database = repaired(), genuine = planned(database), before = exact(database), payload = genuine.acts[0].payload as object;
    const forged: UpgradePlan[] = [
      { ...genuine, acts: [] },
      { ...genuine, acts: [], review: { importOrigins: { repair: "absent" } } },
      { ...genuine, acts: [...genuine.acts, ...genuine.acts] },
      { ...genuine, acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...payload, sources: 4 } }], review: { importOrigins: { repair: "verified", mappings: 3, sources: 4 } } },
      { ...genuine, acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...payload, digest: "f".repeat(64) } }] },
      { ...genuine, acts: [{ kind: RECORD_IMPORT_ORIGINS, payload: { ...payload, receipt: randomUUID() } }] },
    ];
    for (const plan of forged) {
      expect(() => parseUpgradePlan(plan, DOMAINS)).not.toThrow();
      expect(refusalOf(() => upgrade(database, plan))).toMatchObject({ code: "upgrade_plan_unproposed" });
    }
    expect(exact(database)).toEqual(before);
  });

  it("checks the evidence again when it runs, and leaves nothing when it refuses", () => {
    const database = repaired(), plan = planned(database), before = exact(database);
    const damage = (current: Database.Database) => { current.exec(`UPDATE controller_audit_events SET details_json=replace(details_json,'hub-source','hug-source') WHERE ${events}`); };
    expect(refusalOf(() => upgrade(database, plan, damage))).toMatchObject({ code: "upgrade_project_repair_evidence", details: { findings: [evidenceFinding("evidence_damaged")] } });
    expect(refusalOf(() => upgrade(database, plan, current => origin(current, "imported", "hub-source", "another old")))).toMatchObject({ details: { findings: [evidenceFinding("origin_conflict")] } });
    // Evidence that disappeared is not a repair that never was.
    const erase = (current: Database.Database) => { current.exec(`DELETE FROM controller_settings WHERE ${setting}; DELETE FROM controller_audit_events WHERE ${events} OR ${applied}`); };
    expect(refusalOf(() => upgrade(database, plan, erase)).message).toContain(`${RECORD_IMPORT_ORIGINS} found the database other than its plan requires`);
    expect(exact(database)).toEqual(before);
  });

  it("refuses its own result when an insert did not take effect", () => {
    const database = repaired(), plan = planned(database), before = exact(database), prepare = Database.prototype.prepare;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      return prepare.call(this, sql.startsWith("INSERT INTO knowledge_import_origins") ? sql.replace("VALUES(?,?,?)", "SELECT p,s,d FROM (SELECT ? AS p,? AS s,? AS d) WHERE s<>'hub-source'") : sql);
    } as typeof prepare);
    expect(refusalOf(() => upgrade(database, plan)).message).toContain(`${RECORD_IMPORT_ORIGINS} found the database other than its plan requires`);
    vi.restoreAllMocks();
    expect(exact(database)).toEqual(before);
  });

  if (shape > 49) {
    it("keeps equal origins and those it does not know, adds only the missing ones, and proposes the same act either way", () => {
      const database = repaired(), empty = planned(database);
      origin(database, "imported", "hub-source", MAPPINGS[1].from);
      // A transferred source of a repaired project, a repaired project without a recorded source, and another project.
      origin(database, "imported", "later-transfer", MAPPINGS[1].from);
      origin(database, "never-imported", "later-transfer", "foreign old");
      origin(database, "unrelated", "unrelated-source", "third old");
      const before = exact(database).knowledge_import_origins, plan = planned(database);
      expect(upgradePlanHash(plan)).toBe(upgradePlanHash(empty));
      upgrade(database, plan);
      const after = exact(database).knowledge_import_origins;
      expect(after).toMatchObject(before);
      expect(Object.keys(after)).toHaveLength(Object.keys(before).length + ORIGINS.length - 1);
      expect(origins(database)).toEqual(expect.arrayContaining(ORIGINS));
    });

    it("refuses an origin that contradicts the evidence, of a recorded source or of another one of that project", () => {
      for (const source of ["hub-source", "later-transfer"]) {
        const database = repaired(), genuine = planned(database);
        origin(database, "imported", source, "another old");
        const before = exact(database);
        expect(refusalOf(() => planned(database))).toMatchObject({ code: "upgrade_project_repair_evidence", details: { findings: [evidenceFinding("origin_conflict")] } });
        expect(refusalOf(() => upgrade(database, genuine))).toMatchObject({ code: "upgrade_plan_unproposed" });
        expect(exact(database)).toEqual(before);
      }
    });

    it("gives the coordinator's check of a completed upgrade the missing, the contradicted and the exact origins apart", () => {
      const database = repaired();
      marker(database, "complete");
      expect(refusalOf(() => requireRepairEvidence(database, "current"))).toMatchObject({ code: "upgrade_project_repair_evidence", state: "current", details: { findings: [evidenceFinding("origins_missing")] } });
      for (const row of ORIGINS) origin(database, row.project_id, row.source_id, row.derivation_project_id);
      expect(requireRepairEvidence(database, "current")).toMatchObject({ missingOrigins: 0, receipt: { receipt: RUN } });
      database.exec("DELETE FROM knowledge_import_origins WHERE source_id='carried-source'");
      expect(refusalOf(() => requireRepairEvidence(database, "current"))).toMatchObject({ details: { findings: [evidenceFinding("origins_missing")] } });
      origin(database, "transferred", "carried-source", "another old");
      expect(refusalOf(() => requireRepairEvidence(database, "current"))).toMatchObject({ details: { findings: [evidenceFinding("origin_conflict")] } });
    });
  }

  it("records the origins of more than 1000 projects from evidence of several chunks", () => {
    const database = memory(), number = (index: number) => String(index).padStart(4, "0");
    const mappings = Array.from({ length: 1_050 }, (_, index) => ({ from: `old ${number(index)}`, to: `new-${number(index)}` }));
    database.transaction(() => { for (const { to } of mappings) { project(database, to); batch(database, `batch-${to}`, "hub-source", to); } }).immediate();
    const evidence = database.transaction(() => writeRepairEvidence(database, CONTEXT, mappings)).immediate();
    expect(evidence.receipt.events.last - evidence.receipt.events.first).toBeGreaterThan(1);
    upgrade(database, planned(database));
    expect(origins(database)).toEqual(mappings.map(({ from, to }) => ({ project_id: to, source_id: "hub-source", derivation_project_id: from })));
  }, CYCLE);
});

const HANDOFF = { preflight: (database: string) => { preflightSecurityRecoveryHandoff(database); }, acknowledge: acknowledgeRecoveredBackupHandoff };
const canonical = (paths: AppPaths) => join(realpathSync(paths.dataDirectory), "state.sqlite3");
const witnessFile = (paths: AppPaths) => join(securityFenceRoot(canonical(paths)), "witness.json");
const planFile = (paths: AppPaths) => upgradePlanPath(canonical(paths));
const raw = <T,>(paths: AppPaths, read: (database: Database.Database) => T): T => {
  const database = new Database(paths.databasePath, { readonly: true, fileMustExist: true });
  try { return read(database); } finally { database.close(); }
};
/** Changes the file outside its owner, then confirms the fence over the result, as an earlier offline run would have left it. */
function edit(paths: AppPaths, change: (database: Database.Database) => unknown): void {
  const database = unmanagedFixtureDatabase(paths.databasePath);
  try {
    change(database);
    SecurityFence.attach(canonical(paths), database, true);
  } finally { database.close(); }
}
/** The quarantine of `auth fence resume`, as after a restore: the witness no longer proves the file. */
function resume(paths: AppPaths): void {
  rmSync(witnessFile(paths), { force: true });
  const status = maintainSqliteSecurityFence(paths, { action: "inspect" }, HANDOFF);
  expect(maintainSqliteSecurityFence(paths, { action: "resume", expect: status.preflight, mode: "open" }, HANDOFF)).toMatchObject({ trusted: true, quarantined: true, schemaVersion: SUPPORTED_SCHEMA_VERSION });
}
/** A fenced installation of the shape: at 49, or at the supported schema with a pending marker. */
function installation(shape: number): AppPaths {
  const root = mkdtempSync(join(tmpdir(), "repair-origins-"));
  roots.push(root);
  const paths = resolveAppPaths(join(root, "data"), join(root, "state"));
  createFencedAt49(paths.databasePath);
  if (shape > 49) resume(paths);
  return paths;
}
const backups = (paths: AppPaths, calls = { count: 0 }): UpgradeBackup => async source => {
  calls.count++;
  const destination = join(paths.dataDirectory, "..", `backup-${randomUUID()}`);
  return { root: destination, manifest: await createControllerBackup(source, destination, { applicationVersion: "test", attachmentDirectory: paths.knowledgeAttachmentDirectory }) };
};
const untouched = (paths: AppPaths) => ({ database: createHash("sha256").update(readFileSync(paths.databasePath)).digest("hex"), witness: readFileSync(witnessFile(paths), "utf8"),
  plan: existsSync(planFile(paths)) ? readFileSync(planFile(paths), "utf8") : null });
const refusal = async (operation: () => unknown): Promise<Refusal> => { try { await operation(); } catch (error) { return error as Refusal; } throw new Error("expected a refusal"); };
async function apply(paths: AppPaths) {
  const inspection = inspectSqliteUpgrade(paths);
  expect(inspection).toMatchObject({ state: "upgrade_needed", target: SUPPORTED_SCHEMA_VERSION });
  return { inspection, result: await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths)) };
}
/** The database is current, ordinary access is admitted and the evidence has all its origins. */
function expectComplete(paths: AppPaths): void {
  expect(inspectSqliteUpgrade(paths)).toMatchObject({ state: "current" });
  expect(raw(paths, database => requireRepairEvidence(database, "current"))).toMatchObject({ missingOrigins: 0, receipt: { receipt: RUN } });
  new SqliteStateStore(paths.databasePath).close();
}

describe.each(SHAPES)("an upgrade after a project ID repair at schema %i", shape => {
  it("records the origins once: the plan names no old ID, the evidence stays, and an exact retry changes nothing", async () => {
    const paths = installation(shape);
    edit(paths, repair);
    const evidence = raw(paths, readRepairEvidence);
    const { inspection, result } = await apply(paths);
    expect(inspection.plan!.steps).toHaveLength(SUPPORTED_SCHEMA_VERSION - shape);
    expect(inspection.plan!.acts.at(-1)).toMatchObject({ kind: RECORD_IMPORT_ORIGINS, payload: { receipt: RUN, mappings: 3, sources: 5 } });
    expect(inspection.review).toMatchObject({ importOrigins: { repair: "verified", mappings: 3, sources: 5 } });
    expect(inspection.acts!.join("\n")).toContain("Record the import origins of 5 Hub source(s) of the 3 project(s)");
    expectNoStoredId(JSON.stringify(inspection));
    expect(result).toMatchObject({ state: "current", alreadyApplied: false, schemaVersion: SUPPORTED_SCHEMA_VERSION });
    expect(raw(paths, origins)).toEqual(ORIGINS);
    expect(raw(paths, readRepairEvidence)).toEqual({ ...evidence, missingOrigins: 0 });
    expectComplete(paths);

    const calls = { count: 0 }, before = untouched(paths);
    expect(await applySqliteUpgrade(paths, { expect: inspection.planHash! }, backups(paths, calls))).toMatchObject({ alreadyApplied: true, backup: null });
    expect(calls.count).toBe(0);
    expect(untouched(paths)).toEqual(before);
  }, CYCLE);

  it("leaves an installation without a repair as it was: its imports get no origin and the plan no act", async () => {
    const paths = installation(shape);
    edit(paths, imports);
    const { inspection } = await apply(paths);
    expect(inspection.plan!.acts.map(act => act.kind)).not.toContain(RECORD_IMPORT_ORIGINS);
    expect(inspection.review).toMatchObject({ importOrigins: { repair: "absent" } });
    expect(inspection.acts!.join("\n")).not.toContain("import origin");
    expect(raw(paths, origins)).toEqual([]);
    new SqliteStateStore(paths.databasePath).close();
  }, CYCLE);

  it("writes no plan over damaged evidence and keeps an earlier plan, which does not apply either", async () => {
    const paths = installation(shape), calls = { count: 0 };
    edit(paths, repair);
    const { planHash } = inspectSqliteUpgrade(paths);
    edit(paths, database => database.exec(`DELETE FROM controller_audit_events WHERE event_type='${PROJECT_ID_REPAIR_EVENTS.chunk}'`));
    const before = untouched(paths);
    expect(before.plan).not.toBeNull();
    expect(await refusal(() => inspectSqliteUpgrade(paths))).toMatchObject({ code: "upgrade_project_repair_evidence", nextStep: "none", committed: false, details: { findings: [evidenceFinding("events_mismatch")] } });
    expect(await refusal(() => applySqliteUpgrade(paths, { expect: planHash! }, backups(paths, calls)))).toMatchObject({ code: "upgrade_base_changed", committed: false });
    expect(untouched(paths)).toEqual(before);
    expect(calls.count).toBe(0);
  }, CYCLE);

  it("refuses a plan without the act before the backup", async () => {
    const paths = installation(shape), calls = { count: 0 };
    edit(paths, repair);
    const { plan } = inspectSqliteUpgrade(paths);
    const forged: UpgradePlan = { ...plan!, acts: plan!.acts.filter(act => act.kind !== RECORD_IMPORT_ORIGINS), review: { ...plan!.review, importOrigins: { repair: "absent" } } };
    const planHash = upgradePlanHash(forged);
    writeFileSync(planFile(paths), JSON.stringify({ payload: forged, sha256: planHash }), { mode: 0o600 });
    const before = untouched(paths);
    expect(await refusal(() => applySqliteUpgrade(paths, { expect: planHash }, backups(paths, calls)))).toMatchObject({ code: "upgrade_plan_unproposed", committed: false });
    expect(untouched(paths)).toEqual(before);
    expect(calls.count).toBe(0);
  }, CYCLE);

  it("rolls the origins back with a transaction that fails after the act, and records them after the resume", async () => {
    const paths = installation(shape);
    edit(paths, repair);
    const { planHash } = inspectSqliteUpgrade(paths), source = statSync(paths.databasePath), prepare = Database.prototype.prepare;
    let recorded: unknown;
    vi.spyOn(Database.prototype, "prepare").mockImplementation(function (this: Database.Database, sql: string) {
      // On the installation's own file, not on the copy the upgrade rehearses on.
      if (sql.startsWith("INSERT INTO controller_audit_events") && sql.includes("'authentication.upgrade_applied'") && !this.memory && statSync(this.name, { throwIfNoEntry: false })?.ino === source.ino) {
        recorded = origins(this);
        throw new Error("fixture audit fault");
      }
      return prepare.call(this, sql);
    } as typeof prepare);
    expect(await refusal(() => applySqliteUpgrade(paths, { expect: planHash! }, backups(paths)))).toMatchObject({ code: "upgrade_outcome_uncertain", nextStep: "auth fence resume", committed: false });
    vi.restoreAllMocks();
    expect(recorded).toEqual(ORIGINS);
    expect(raw(paths, database => database.prepare("SELECT max(version) FROM schema_migrations").pluck().get())).toBe(shape);
    // The quarantine keeps the evidence and writes no origin.
    resume(paths);
    expect(raw(paths, origins)).toEqual([]);
    expect(raw(paths, readRepairEvidence)).toMatchObject({ state: "verified", missingOrigins: ORIGINS.length, receipt: { schema: shape } });
    await apply(paths);
    expect(raw(paths, origins)).toEqual(ORIGINS);
    expectComplete(paths);
  }, CYCLE);
});

describe("the origins through a quarantine and a later upgrade", () => {
  it("a quarantine after the repair completes with a malformed receipt and an empty table; only the upgrade refuses", async () => {
    const paths = installation(49);
    edit(paths, database => { repair(database); database.prepare("UPDATE controller_settings SET value_json='{' WHERE key=?").run(PROJECT_ID_REPAIR_SETTING); });
    resume(paths);
    expect(raw(paths, origins)).toEqual([]);
    const before = untouched(paths);
    expect(await refusal(() => inspectSqliteUpgrade(paths))).toMatchObject({ code: "upgrade_project_repair_evidence", details: { findings: [evidenceFinding("receipt_malformed")] } });
    expect(untouched(paths)).toEqual(before);
  }, CYCLE);

  it("a later upgrade of a completed database finds every origin equal, keeps the rows and those of a transfer, and adds none", async () => {
    const paths = installation(49);
    edit(paths, repair);
    await apply(paths);
    // After the upgrade: a project transferred with its origins, and a new source of a repaired project.
    edit(paths, database => {
      project(database, "arrived");
      origin(database, "arrived", "arrived-source", "foreign old");
      batch(database, "batch-later", "later-source", "imported", "published", LATER);
      sourceRow(database, "row-later", "imported", "later-source", "batch-later");
    });
    const before = raw(paths, exact).knowledge_import_origins;
    resume(paths);
    expect(raw(paths, exact).knowledge_import_origins).toEqual(before);
    const { inspection } = await apply(paths);
    expect(inspection.plan!.acts.at(-1)).toMatchObject({ kind: RECORD_IMPORT_ORIGINS, payload: { receipt: RUN, sources: 5 } });
    expect(raw(paths, exact).knowledge_import_origins).toEqual(before);
    expectComplete(paths);
  }, CYCLE);

  it("a later upgrade adds only the origin that is missing, and refuses one that contradicts the evidence", async () => {
    const paths = installation(49);
    edit(paths, repair);
    await apply(paths);
    resume(paths);
    edit(paths, database => database.exec("DELETE FROM knowledge_import_origins WHERE source_id='hub-source'"));
    await apply(paths);
    expect(raw(paths, origins)).toEqual(ORIGINS);
    resume(paths);
    edit(paths, database => database.exec("UPDATE knowledge_import_origins SET derivation_project_id='another old' WHERE source_id='carried-source'"));
    const before = untouched(paths);
    expect(await refusal(() => inspectSqliteUpgrade(paths))).toMatchObject({ code: "upgrade_project_repair_evidence", details: { findings: [evidenceFinding("origin_conflict")] } });
    expect(untouched(paths)).toEqual(before);
  }, CYCLE);
});
