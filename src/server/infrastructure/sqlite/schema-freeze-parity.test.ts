// test-tier: heavy (durable SQLite upgrades)
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type Database from "better-sqlite3";
import { afterEach, describe, expect, it } from "vitest";
import { unmanagedFixtureDatabase } from "../../unmanaged-sqlite-fixture";
import { claimAuditIndex } from "./claim-cutover-migration";
import { establishFixtureSecurity, upgradeFixture } from "./fixtures/protected-security";
import { createFencedAt49, schemaAt49 } from "./fixtures/released-schema";
import { applyRegistryMigration } from "./migration-registry";
import { OPERATOR_REBUILT_TABLES } from "./operator-principal-migration";
import { REMOTE_HISTORY_INDEXES, REMOTE_REBUILT_TABLES } from "./remote-registration-migration";
import { inspectSchema } from "./schema-inspection";
import { SqliteStateStore } from "./sqlite-state-store";
import { structuralSteps } from "./upgrade-plan";

/**
 * One frozen schema whatever its lineage: created by this release, upgraded
 * from the released 49, and established from schema 28, the schema of the
 * public 0.1.1 release, then upgraded.
 */
const roots: string[] = [];
afterEach(() => { for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function databasePath(): string {
  const root = mkdtempSync(join(tmpdir(), "freeze-parity-")); roots.push(root);
  const directory = join(root, "data"); mkdirSync(directory, { mode: 0o700 });
  return join(directory, "state.sqlite3");
}
const read = <T,>(path: string, operation: (database: Database.Database) => T): T => {
  const database = unmanagedFixtureDatabase(path, { readonly: true });
  try { return operation(database); } finally { database.close(); }
};
/**
 * A schema-28 installation: the frozen schema 26, then exactly what the
 * released steps 27 (one index) and 28 (the registry's own columns) do.
 */
function baseline28(seed: (database: Database.Database) => void = () => {}): string {
  const path = databasePath(), database = unmanagedFixtureDatabase(path);
  try {
    database.exec(readFileSync(new URL("./fixtures/schema-v26.sql", import.meta.url), "utf8"));
    database.exec(`CREATE INDEX IF NOT EXISTS knowledge_import_sources_target ON knowledge_import_sources(project_id,target_kind,target_id);
      INSERT INTO schema_migrations(version,applied_at) VALUES(27,'2026-11-01T00:00:00.000Z')`);
    applyRegistryMigration(database);
    seed(database);
    expect(inspectSchema(database).version).toBe(28);
  } finally { database.close(); }
  chmodSync(path, 0o600);
  return path;
}

type SchemaObject = { type: string; name: string; tbl_name: string; sql: string | null };
type Step = { version: number; name: string | null; checksum: string | null };
const catalogue = (database: Database.Database) => database.prepare("SELECT type,name,tbl_name,sql FROM sqlite_master ORDER BY type,name").all() as SchemaObject[];
const registry = (database: Database.Database) => database.prepare("SELECT version,name,checksum FROM schema_migrations ORDER BY version").all() as Step[];
const marker = (database: Database.Database) => database.prepare("SELECT state,plan_hash FROM upgrade_marker").all();
/** Text as the released recognition compares it: an older release indented the same statement differently. */
const unspaced = (object: SchemaObject) => ({ ...object, sql: object.sql?.replace(/\s+/g, "").toLowerCase() ?? null });

describe("one frozen schema from every lineage", () => {
  it("records the same registry and the same objects in a fresh, an upgraded and an established database", async () => {
    const fresh = databasePath(), upgraded = databasePath(), established = baseline28();
    new SqliteStateStore(fresh).close();
    createFencedAt49(upgraded);
    const upgradedPlan = await upgradeFixture(upgraded);
    establishFixtureSecurity(established, 64);
    expect(read(established, marker)).toEqual([{ state: "pending", plan_hash: null }]);
    const establishedPlan = await upgradeFixture(established);

    const lineages = [[fresh, null], [upgraded, upgradedPlan], [established, establishedPlan]] as const;
    const reference = read(fresh, registry);
    expect(reference.map(step => step.version)).toEqual(Array.from({ length: 64 }, (_, index) => index + 1));
    expect(reference.slice(49)).toEqual(structuralSteps(49, 64));
    for (const [path, plan] of lineages) {
      expect(read(path, inspectSchema)).toEqual({ version: 64, fresh: false });
      // Only a fresh installation is complete without a plan.
      expect(read(path, marker)).toEqual([{ state: "complete", plan_hash: plan }]);
      expect(read(path, registry)).toEqual(reference);
    }
    expect([upgradedPlan, establishedPlan]).toEqual([expect.stringMatching(/^[0-9a-f]{64}$/), expect.stringMatching(/^[0-9a-f]{64}$/)]);

    const objects = read(fresh, catalogue), older = read(established, catalogue);
    expect(read(upgraded, catalogue)).toEqual(objects);
    expect(older.map(unspaced)).toEqual(objects.map(unspaced));
    // What the transition creates or rebuilds, and every trigger, has one exact text in the older lineage too.
    const released = unmanagedFixtureDatabase();
    let before: Set<string>;
    try { before = new Set(catalogue(schemaAt49(released, true)).map(object => `${object.type} ${object.name}`)); } finally { released.close(); }
    const rebuilt = new Set<string>([...OPERATOR_REBUILT_TABLES, ...REMOTE_REBUILT_TABLES]);
    const ofTransition = (list: SchemaObject[]) => list.filter(object => object.type === "trigger" || !before.has(`${object.type} ${object.name}`) || (object.type === "table" && rebuilt.has(object.name)));
    expect(ofTransition(objects).length).toBeGreaterThan(rebuilt.size);
    expect(ofTransition(older)).toEqual(ofTransition(objects));

    // The indexes the request list, the claim history and claim ownership depend on, by name.
    const indexes = new Map(objects.filter(object => object.type === "index").map(object => [object.name, object.sql]));
    for (const [name, columns] of Object.entries(REMOTE_HISTORY_INDEXES)) expect(indexes.get(name)).toBe(`CREATE INDEX ${name} ON ${columns}`);
    expect(indexes.get("claim_audit_history")).toBe(claimAuditIndex);
    expect(indexes.get("registration_claim_slots_claim")).toMatch(/^CREATE UNIQUE INDEX /);
    expect(indexes.get("one_active_reservation_per_project")).toMatch(/^CREATE UNIQUE INDEX /);
    for (const name of ["registration_claim_slots_expiry", "remote_verification_requests_queue", "remote_verification_attempts_request"]) expect(indexes.has(name), name).toBe(true);

    // Each is what an ordinary start admits.
    for (const [path] of lineages) new SqliteStateStore(path).close();
  }, 30_000);
});

const PHASES = ["passed", "failed", "cancelled", "timed_out", "interrupted"] as const;
const digest = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
/** Finished run `index` of a release without telemetry or, here, source evidence; the projects alternate in ID order. */
const legacyRun = (index: number) => {
  const project = index % 2 ? "beta" : "alpha", at = (second: number) => new Date(Date.UTC(2026, 9, 1, 8, index, second)).toISOString();
  return {
    id: `run-${String(index).padStart(3, "0")}`, project_id: project, worktree_path: `/fixture/${project}`, worktree_head: "a".repeat(40), worktree_dirty: 0,
    preset_id: "node:test", preset_name: "test", adapter: "node", actor: "fixture", phase: PHASES[index % PHASES.length], executable: "pnpm",
    args_json: JSON.stringify(["test", `--shard=${index}`]), cwd: `/fixture/${project}/app`, queued_at: at(0), started_at: at(1), finished_at: at(2),
    exit_code: index % PHASES.length === 0 ? 0 : index % PHASES.length === 1 ? 1 : null, signal: index % PHASES.length === 3 ? "SIGKILL" : null, logs_json: JSON.stringify([`line ${index}`]),
  };
};
type LegacyRun = ReturnType<typeof legacyRun>;
/** The summary step 29 stores for such a run, as literals: unknown stays unknown, and no duration is inferred from the timestamps. */
const expectedSummary = (run: LegacyRun) => ({
  version: 1, runId: run.id, projectId: run.project_id, presetId: run.preset_id, worktreePath: run.worktree_path,
  commandDigest: digest([run.executable, JSON.parse(run.args_json), run.cwd]), profileDigest: digest(["clean", "unit", null]),
  sourceIdentity: { head: null, statusDigest: null, dirty: null }, queuedAt: run.queued_at, startedAt: run.started_at, finishedAt: run.finished_at,
  phase: run.phase, processOutcome: null, attribution: "legacy_unknown", sourceReasonCodes: ["legacy_evidence_unavailable"], exitCode: run.exit_code, signal: run.signal,
  telemetry: {
    version: 1, availability: "legacy_unknown",
    resources: {
      version: 1, source: "linux_proc_process_group", cpuNormalization: "one_core_100_percent", coverage: "sampled_members_remaining_in_owned_pgid", status: "legacy_unknown",
      intervalMs: null, sampleCount: 0, attemptCount: 0, missingSampleCount: 0, partialSampleCount: 0, cpuIntervalCount: 0, observedCpuWindowMs: 0,
      peakSampledRssBytes: null, peakSampledCpuPercent: null, peakSampledProcessCount: null, firstSampledAt: null, lastSampledAt: null, reasons: ["legacy_unknown"],
    },
    admittedAt: null, prepareFinishedAt: null, spawnedAt: null, exitedAt: null, stopRequestedAt: null, cleanupStartedAt: null, cleanupFinishedAt: null,
    finalizationStartedAt: null, finalizedAt: null, recoveredAt: null,
    durations: { queueMs: null, prepareMs: null, processMs: null, cleanupMs: null, finalizationMs: null, totalMs: null, runnerWaitMs: null },
    termination: "unknown", cleanup: "unknown",
  },
});

describe("the summary backfill of step 29", () => {
  // Its checksum covers the step's text, not the live summary code that fills the rows.
  it("summarises every finished run of a schema-28 installation once, and the upgrade keeps those rows", async () => {
    // More than one page of 64, and at most 50 for each project, as retention leaves them.
    const runs = Array.from({ length: 80 }, (_, index) => legacyRun(index)), columns = Object.keys(runs[0]);
    const path = baseline28(database => {
      for (const [index, project] of ["alpha", "beta"].entries()) {
        database.prepare(`INSERT INTO projects(id,name,repository_path,port,executable,args_json,healthcheck_path,startup_timeout_ms,created_at,updated_at)
          VALUES(?,?,?,?,'pnpm','["dev"]','/',45000,'2026-10-01T00:00:00.000Z','2026-10-01T00:00:00.000Z')`).run(project, project, `/fixture/${project}`, 4320 + index);
      }
      const insert = database.prepare(`INSERT INTO test_runs(${columns.join(",")}) VALUES(${columns.map(column => `@${column}`).join(",")})`);
      for (const run of runs) insert.run(run);
    });
    const summaries = () => read(path, database => database.prepare("SELECT run_id,project_id,queued_at,terminal,bytes,summary_json FROM test_run_summaries ORDER BY run_id").all()) as
      Array<{ run_id: string; project_id: string; queued_at: string; terminal: number; bytes: number; summary_json: string }>;
    const coverage = () => read(path, database => database.prepare("SELECT * FROM test_summary_coverage ORDER BY project_id").all());
    const kept = () => read(path, database => database.prepare(`SELECT ${columns.join(",")} FROM test_runs ORDER BY id`).all());

    establishFixtureSecurity(path, 64);
    const backfilled = summaries(), covered = coverage();
    expect(backfilled.map(row => ({ ...row, summary_json: JSON.parse(row.summary_json) as unknown }))).toEqual(runs.map((run, index) => ({
      run_id: run.id, project_id: run.project_id, queued_at: run.queued_at, terminal: 1, bytes: Buffer.byteLength(backfilled[index].summary_json), summary_json: expectedSummary(run),
    })));
    expect(covered).toEqual(["alpha", "beta"].map(project => ({
      project_id: project, records: 40, bytes: backfilled.filter(row => row.project_id === project).reduce((sum, row) => sum + row.bytes, 0), evicted: 0, last_pruned_at: null,
    })));
    expect(kept()).toEqual(runs);

    expect(await upgradeFixture(path)).toMatch(/^[0-9a-f]{64}$/);
    expect(read(path, marker)).toMatchObject([{ state: "complete" }]);
    expect(summaries()).toEqual(backfilled);
    expect(coverage()).toEqual(covered);
    expect(kept()).toEqual(runs);
  }, 30_000);
});
