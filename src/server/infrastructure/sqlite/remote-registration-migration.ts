import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { epochFenceTriggers } from "./fence-epoch-migration";
import { schemaTarget } from "./migration-registry";
import { OPERATOR_SUBMITTER_GUARDS } from "./operator-principal-migration";
import { rebuildStatements, rebuildTables } from "./table-rebuild";

/**
 * Step 63: remote verification under the project's own ID, and workers that an
 * administrator registers. It is provisional until the release candidate.
 *
 * The step changes structure only. Every row keeps its rowid and its values:
 *
 * - `remote_workers`: a worker of an old release keeps its principal and has
 *   generation 0 until an administrator registers it. A registration has a
 *   generation above 0, who made it and when, no principal, and the agent
 *   account the worker signs in with, or NULL for the installation.
 * - `remote_verification_requests`: `project_id` names a project. The remote
 *   identity an old request named moves to `identity_project_id`, and exactly
 *   one of the two is set. New requests have no idempotency key of their own.
 *   The local operator may submit, so the reserved author's two guards on
 *   `requested_by` go; every other guard stays.
 * - `remote_verification_attempts`: the generation of the worker the attempt
 *   was assigned under, NULL for an attempt of an old release.
 * - `remote_worker_projects` (new, fenced): the projects a worker verifies,
 *   with the presets it may run there.
 * - Indexes for the request list (`REMOTE_HISTORY_INDEXES`). The queue index
 *   begins with the phase, so a project's history would otherwise be found by
 *   reading the whole installation's.
 *
 * The grant tables of old releases stay as data; nothing here reads them.
 */
export const REMOTE_REGISTRATION_VERSION = 63;
/** Fence coverage the step adds. The rebuilt tables keep theirs. */
export const REMOTE_REGISTRATION_SECURITY_TABLES = ["remote_worker_projects"] as const;
export const remoteRegistrationFenceTriggers = epochFenceTriggers(REMOTE_REGISTRATION_SECURITY_TABLES);

/** The tables the step rebuilds, in the order it rebuilds them. */
export const REMOTE_REBUILT_TABLES = Object.freeze(["remote_workers", "remote_verification_requests", "remote_verification_attempts"] as const);
export type RemoteRebuiltTable = typeof REMOTE_REBUILT_TABLES[number];

/** The definition of each rebuilt table, after its name: the columns of step 62 in their order, then the new ones. */
export const REMOTE_TABLE_DEFINITIONS: Readonly<Record<RemoteRebuiltTable, string>> = Object.freeze({
  remote_workers: `(
  id TEXT PRIMARY KEY,
  principal_id TEXT UNIQUE REFERENCES remote_principals(id),
  name TEXT NOT NULL,
  status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
  last_contact_at TEXT,
  account_id TEXT REFERENCES remote_principals(id) CHECK(account_id NOT IN ('installation', 'operator')),
  generation INTEGER NOT NULL DEFAULT 0 CHECK(typeof(generation) = 'integer' AND generation BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER}),
  registered_at TEXT,
  registered_by TEXT REFERENCES remote_principals(id),
  CHECK((generation = 0) = (registered_at IS NULL)),
  CHECK((generation = 0) = (registered_by IS NULL)),
  CHECK((generation = 0) = (principal_id IS NOT NULL)),
  CHECK(generation > 0 OR account_id IS NULL)
)`,
  remote_verification_requests: `(
  id TEXT PRIMARY KEY,
  project_id TEXT REFERENCES knowledge_projects(id),
  worker_id TEXT NOT NULL REFERENCES remote_workers(id),
  requested_by TEXT NOT NULL REFERENCES remote_principals(id),
  commit_sha TEXT NOT NULL,
  preset_id TEXT NOT NULL,
  idempotency_key TEXT,
  phase TEXT NOT NULL CHECK(phase IN ('pending', 'assigned', 'completed', 'cancelled')),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  identity_project_id TEXT REFERENCES remote_project_identities(id),
  UNIQUE(requested_by, idempotency_key),
  CHECK((project_id IS NULL) <> (identity_project_id IS NULL))
)`,
  remote_verification_attempts: `(
  id TEXT PRIMARY KEY,
  request_id TEXT NOT NULL REFERENCES remote_verification_requests(id),
  worker_id TEXT NOT NULL REFERENCES remote_workers(id),
  sequence INTEGER NOT NULL CHECK(sequence > 0),
  phase TEXT NOT NULL CHECK(phase IN (
    'assigned', 'preparing', 'running', 'succeeded', 'failed',
    'cancel_requested', 'cancelled', 'uncertain'
  )),
  version INTEGER NOT NULL CHECK(version > 0),
  local_run_id TEXT,
  executed_commit_sha TEXT,
  failure_kind TEXT CHECK(failure_kind IN ('setup', 'execution')),
  error_code TEXT,
  accepted_at TEXT NOT NULL,
  last_reported_at TEXT NOT NULL,
  finished_at TEXT,
  worker_generation INTEGER CHECK(worker_generation > 0),
  UNIQUE(request_id, sequence)
)`,
});
/** The columns of each table at step 62; the step refuses a table that has any other. */
export const REMOTE_COLUMNS_BEFORE: Readonly<Record<RemoteRebuiltTable, readonly string[]>> = Object.freeze({
  remote_workers: ["id", "principal_id", "name", "status", "last_contact_at"],
  remote_verification_requests: ["id", "project_id", "worker_id", "requested_by", "commit_sha", "preset_id", "idempotency_key", "phase", "created_at", "updated_at"],
  remote_verification_attempts: ["id", "request_id", "worker_id", "sequence", "phase", "version", "local_run_id", "executed_commit_sha", "failure_kind", "error_code",
    "accepted_at", "last_reported_at", "finished_at"],
});
/** Every column a step-62 table has, copied as it is; only the project of a request changes its column. */
const copy = (table: RemoteRebuiltTable) => ["rowid", ...REMOTE_COLUMNS_BEFORE[table]]
  .map(column => [table === "remote_verification_requests" && column === "project_id" ? "identity_project_id" : column, column] as const);
const rebuilds = REMOTE_REBUILT_TABLES.map(table => ({
  table, columns: REMOTE_COLUMNS_BEFORE[table], statements: rebuildStatements(table, "_s63", REMOTE_TABLE_DEFINITIONS[table], copy(table)),
}));

/**
 * A project's requests by time, with and without a submitter and a worker.
 * Exactly one of the two project columns is set, so one index serves a project
 * and an old remote identity: the other column is compared with NULL. An
 * attempt that succeeded is found by its worker's generation, and an identity
 * by the project it is mapped to.
 */
export const REMOTE_HISTORY_INDEXES = Object.freeze({
  remote_verification_requests_history: "remote_verification_requests(project_id, identity_project_id, created_at, id)",
  remote_verification_requests_history_submitter: "remote_verification_requests(project_id, identity_project_id, requested_by, created_at, id)",
  remote_verification_requests_history_worker: "remote_verification_requests(project_id, identity_project_id, worker_id, created_at, id)",
  remote_verification_requests_history_worker_submitter: "remote_verification_requests(project_id, identity_project_id, worker_id, requested_by, created_at, id)",
  remote_verification_attempts_succeeded: "remote_verification_attempts(worker_id, worker_generation, request_id) WHERE phase = 'succeeded'",
  remote_project_identities_parent: "remote_project_identities(parent_project_id, id)",
});

const additions = [`CREATE TABLE remote_worker_projects (
  worker_id TEXT NOT NULL REFERENCES remote_workers(id),
  project_id TEXT NOT NULL REFERENCES knowledge_projects(id),
  preset_ids_json TEXT NOT NULL CHECK(typeof(preset_ids_json) = 'text' AND json_valid(preset_ids_json) AND json_type(preset_ids_json) = 'array'),
  PRIMARY KEY(worker_id, project_id)
) WITHOUT ROWID`,
"CREATE INDEX remote_worker_projects_project ON remote_worker_projects(project_id, worker_id)",
...Object.entries(REMOTE_HISTORY_INDEXES).map(([name, columns]) => `CREATE INDEX ${name} ON ${columns}`),
...remoteRegistrationFenceTriggers.map(trigger => trigger.sql)];
const retirement = OPERATOR_SUBMITTER_GUARDS.map(name => `DROP TRIGGER ${name}`);

/** `sql` is every statement the step executes, in order; the rebuilt tables' indexes and triggers return from their stored text. */
export const remoteRegistrationMigration = {
  version: REMOTE_REGISTRATION_VERSION, name: "remote-worker-registrations",
  sql: [...retirement, ...rebuilds.flatMap(rebuild => rebuild.statements), ...additions].map(sql => `${sql};`).join("\n"),
};
export const remoteRegistrationChecksum = createHash("sha256")
  .update(`${REMOTE_REGISTRATION_VERSION}\0${remoteRegistrationMigration.name}\0${remoteRegistrationMigration.sql}`).digest("hex");

/** DDL and fixed copies into unfenced tables, inside the ordered schema transaction (foreign keys off). */
export function applyRemoteRegistrationMigration(database: Database.Database): void {
  schemaTarget(REMOTE_REGISTRATION_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=63").get()) return;
  if (!database.inTransaction || database.pragma("foreign_keys", { simple: true })) throw new Error("Migration 63 requires the ordered schema transaction with FK enforcement disabled.");
  for (const statement of retirement) database.exec(statement);
  rebuildTables(database, "step-63", rebuilds);
  for (const statement of additions) database.exec(statement);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(63,?,?,?)")
    .run(new Date().toISOString(), remoteRegistrationMigration.name, remoteRegistrationChecksum);
}

/** Whether a quarantine can still advance every registration. */
export function remoteGenerationsExhausted(database: Database.Database): boolean {
  return Boolean(database.prepare("SELECT 1 FROM remote_workers WHERE generation>=? LIMIT 1").get(Number.MAX_SAFE_INTEGER - 1));
}

/**
 * The quarantine's part: no restored registration works. Every worker is
 * revoked, and a registered one also advances its generation, so an attempt
 * assigned before belongs to a registration that no longer exists. A worker of
 * an old release has no registration and stays at generation 0.
 */
export function revokeRemoteWorkers(database: Database.Database): void {
  database.prepare("UPDATE remote_workers SET status='revoked',generation=CASE WHEN generation>0 THEN generation+1 ELSE 0 END").run();
}
