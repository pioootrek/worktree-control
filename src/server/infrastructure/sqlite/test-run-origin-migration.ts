import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { epochFenceTriggers } from "./fence-epoch-migration";
import { schemaTarget } from "./migration-registry";

export const TEST_RUN_ORIGIN_VERSION = 62;
export const TEST_RUN_ORIGIN_TABLES = ["test_run_origins"] as const;
export const testRunOriginFenceTriggers = epochFenceTriggers(TEST_RUN_ORIGIN_TABLES);

// No backfill and no reference to a live session. A session can expire long
// before its job does. Keep the origin until BOTH retention policies evict
// the run, including during recovery with foreign keys disabled.
const table = `CREATE TABLE test_run_origins (
  run_id TEXT PRIMARY KEY NOT NULL,
  credential_id TEXT,
  credential_generation INTEGER,
  intent_key TEXT,
  origin_json TEXT NOT NULL CHECK(typeof(origin_json)='text' AND length(CAST(origin_json AS BLOB)) BETWEEN 1 AND 65536 AND json_valid(origin_json)),
  CHECK(credential_id IS json_extract(origin_json,'$.intent.credentialId')
    AND credential_generation IS json_extract(origin_json,'$.intent.credentialGeneration')
    AND intent_key IS json_extract(origin_json,'$.intent.key'))
) WITHOUT ROWID`;
const index = `CREATE UNIQUE INDEX test_run_intent_key ON test_run_origins(credential_id,credential_generation,intent_key)
  WHERE intent_key IS NOT NULL`;
function trigger(name: string, operation: string, body: string) {
  return { name, sql: `CREATE TRIGGER ${name} ${operation} BEGIN ${body}; END` };
}
export const testRunOriginTriggers = [
  trigger("test_run_origin_insert", "BEFORE INSERT ON test_run_origins", `SELECT RAISE(ABORT,'invalid test run origin')
    WHERE EXISTS(SELECT 1 FROM test_run_origins WHERE run_id=NEW.run_id)
       OR EXISTS(SELECT 1 FROM test_run_origins WHERE credential_id=NEW.credential_id
           AND credential_generation=NEW.credential_generation AND intent_key=NEW.intent_key)
       OR NOT EXISTS(SELECT 1 FROM test_runs WHERE id=NEW.run_id AND phase='queued'
           AND project_id=json_extract(NEW.origin_json,'$.registrationId'))`),
  trigger("test_run_origin_update", "BEFORE UPDATE ON test_run_origins", "SELECT RAISE(ABORT,'immutable test run origin')"),
  trigger("test_run_origin_delete", "BEFORE DELETE ON test_run_origins", `SELECT RAISE(ABORT,'retained test run origin')
    WHERE EXISTS(SELECT 1 FROM test_runs WHERE id=OLD.run_id)
       OR EXISTS(SELECT 1 FROM test_run_summaries WHERE run_id=OLD.run_id)`),
  trigger("test_run_origin_trim", "AFTER DELETE ON test_runs", `DELETE FROM test_run_origins WHERE run_id=OLD.id
    AND NOT EXISTS(SELECT 1 FROM test_run_summaries WHERE run_id=OLD.id)`),
  trigger("test_run_origin_summary_trim", "AFTER DELETE ON test_run_summaries", `DELETE FROM test_run_origins WHERE run_id=OLD.run_id
    AND NOT EXISTS(SELECT 1 FROM test_runs WHERE id=OLD.run_id)`),
  trigger("test_run_origin_reuse", "BEFORE INSERT ON test_runs", `SELECT RAISE(ABORT,'retained test run identity')
    WHERE NOT EXISTS(SELECT 1 FROM test_runs WHERE id=NEW.id)
      AND EXISTS(SELECT 1 FROM test_run_origins WHERE run_id=NEW.id)`),
];
export const testRunOriginMigration = {
  version: TEST_RUN_ORIGIN_VERSION, name: "test-run-origins",
  sql: [table, index, ...[...testRunOriginFenceTriggers, ...testRunOriginTriggers].map(item => item.sql)].map(sql => `${sql};`).join("\n"),
};
export const testRunOriginChecksum = createHash("sha256")
  .update(`${TEST_RUN_ORIGIN_VERSION}\0${testRunOriginMigration.name}\0${testRunOriginMigration.sql}`).digest("hex");

export function applyTestRunOriginMigration(database: Database.Database): void {
  schemaTarget(TEST_RUN_ORIGIN_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=62").get()) return;
  if (!database.inTransaction) throw new Error("Migration 62 requires the ordered schema transaction.");
  database.exec(testRunOriginMigration.sql);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(62,?,?,?)")
    .run(new Date().toISOString(), testRunOriginMigration.name, testRunOriginChecksum);
}
