import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND, OPERATOR_PROVENANCE_METHODS, type OperatorProvenanceMethod } from "@/shared/contracts/operator-provenance";
import { schemaTarget } from "./migration-registry";
import { rebuildStatements, rebuildTables } from "./table-rebuild";

/**
 * Step 56 (S2-1): the reserved local operator author. It is provisional until
 * the release candidate; a database migrated by an unreleased build is
 * disposable.
 *
 * The step changes structure only, in the one schema transaction, with
 * foreign-key enforcement off (as steps 39 and 42 did):
 *
 * - `remote_principals` is rebuilt with kind `operator` allowed only for the
 *   reserved ID and only active: `CHECK((id='operator')=(kind='operator'))`
 *   and `CHECK(kind<>'operator' OR status='active')`.
 * - `knowledge_history` is rebuilt with the two local provenance methods
 *   allowed exactly for the reserved author:
 *   `CHECK((authentication_method IN ('local_socket','local_lock'))=(principal_id='operator'))`.
 * - `knowledge_import_batches` is rebuilt with the offline method allowed
 *   exactly for the reserved author: Hub import runs under the offline
 *   controller lock, never through the socket, so `local_lock` joins the
 *   method list (before the historical default `legacy_unknown`, which stays
 *   last and stays the default) and
 *   `CHECK((authentication_method='local_lock')=(actor_principal_id='operator'))`;
 *   `local_socket` is not a batch method at all.
 * - Guard triggers keep the reserved row single, immutable and undeletable,
 *   and refuse it as the principal of every credential, grant, role, runtime,
 *   worker, lease, requester and provider-subject row ({@link OPERATOR_AUTHORITY_COLUMNS}).
 *
 * The rebuilds keep every row (with its rowid), every column in its order,
 * every key and foreign key (the staging rows and import sources keep
 * referring to their batches), every index and trigger of the table and every
 * trigger elsewhere that names it, re-created from their stored text, and the
 * exact AUTOINCREMENT watermark of `knowledge_history`, even when its highest
 * rows were deleted. Old `installation` / `none` history and old batch methods
 * (`legacy_unknown` included) keep their labels: the step relabels nothing,
 * and creates no grant for the reserved author.
 *
 * The reserved row itself is written by two separate, explicit
 * initializations only, never by an ordinary opening of an existing database:
 * - a fresh installation (the schema transaction began on an empty database)
 *   inserts it inside this step, after the rebuilt table holds its copied rows
 *   and before the table's triggers exist again, so no fence trigger fires
 *   before the fence registers its function (as step 50 writes its marker row);
 * - every other database leaves the step without it, with its upgrade marker
 *   pending, and the explicit upgrade's operator act creates it
 *   (`operator-upgrade-acts.ts`) inside the upgrade's fenced transaction.
 * From step 56 `validateDatabase` requires the row whenever the marker is
 * `complete`, so an ordinary opening never admits a database without it and
 * never creates it.
 *
 * An existing principal with the reserved ID is a collision. It is never
 * converted, replaced or read as the operator: the explicit upgrade, the
 * fence establishment and the resume refuse it before they change anything
 * ({@link operatorCollision}), and the step itself refuses it again.
 */
export const OPERATOR_PRINCIPAL_VERSION = 56;

// The canonical constants become SQL literals; they are fixed identifiers, checked here once.
if (!/^[a-z_]+$/.test(OPERATOR_PRINCIPAL_ID) || !/^[a-z_]+$/.test(OPERATOR_PRINCIPAL_KIND) || OPERATOR_PROVENANCE_METHODS.some(method => !/^[a-z_]+$/.test(method))) {
  throw new Error("The reserved operator constants must be plain SQL identifiers.");
}
const ID = `'${OPERATOR_PRINCIPAL_ID}'`;
const KIND = `'${OPERATOR_PRINCIPAL_KIND}'`;
const LOCAL_METHODS = OPERATOR_PROVENANCE_METHODS.map(method => `'${method}'`).join(", ");
/** The one method a Hub import batch by the reserved author records: the offline controller lock. */
export const OPERATOR_IMPORT_METHOD: OperatorProvenanceMethod = "local_lock";
if (!OPERATOR_PROVENANCE_METHODS.includes(OPERATOR_IMPORT_METHOD)) throw new Error("The import method must be a provenance method of the reserved operator.");
const IMPORT_METHOD = `'${OPERATOR_IMPORT_METHOD}'`;

/** The tables the step rebuilds, in the order it rebuilds them. */
export const OPERATOR_REBUILT_TABLES = Object.freeze(["remote_principals", "knowledge_history", "knowledge_import_batches"] as const);
export type OperatorRebuiltTable = typeof OPERATOR_REBUILT_TABLES[number];
type RebuiltTable = OperatorRebuiltTable;

/**
 * The column definitions of each rebuilt table at step 56, after its name.
 * The columns, their order, types, defaults, keys and foreign keys are those
 * of step 55; only the constraints named in the module comment are new.
 * `knowledge_import_batches` keeps the column step 26 appended last and its
 * unique key after it, where SQLite's ADD COLUMN placed it.
 */
export const OPERATOR_TABLE_DEFINITIONS: Readonly<Record<RebuiltTable, string>> = Object.freeze({
  remote_principals: `(
  id TEXT PRIMARY KEY,
  kind TEXT NOT NULL CHECK(kind IN ('owner', 'agent', 'worker', 'installation', 'human', ${KIND})),
  status TEXT NOT NULL CHECK(status IN ('active', 'revoked')),
  CHECK((id = ${ID}) = (kind = ${KIND})),
  CHECK(kind <> ${KIND} OR status = 'active')
)`,
  knowledge_history: `(
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  project_id TEXT NOT NULL REFERENCES knowledge_projects(id),
  record_kind TEXT NOT NULL CHECK(record_kind IN ('project', 'thread', 'reply', 'task', 'relation', 'memory')),
  record_id TEXT NOT NULL,
  operation TEXT NOT NULL CHECK(operation IN ('created', 'updated', 'archived', 'linked', 'unlinked', 'approved', 'superseded')),
  previous_json TEXT,
  principal_id TEXT NOT NULL REFERENCES remote_principals(id),
  authentication_method TEXT NOT NULL CHECK(authentication_method IN ('owner_session', 'agent_token', 'worker_token', 'installation_token', 'none', 'provider_session', ${LOCAL_METHODS})),
  revision INTEGER NOT NULL CHECK(revision > 0),
  created_at TEXT NOT NULL,
  CHECK((authentication_method IN (${LOCAL_METHODS})) = (principal_id = ${ID}))
)`,
  knowledge_import_batches: `(
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  plan_hash TEXT NOT NULL,
  source_id TEXT NOT NULL,
  source_repository TEXT NOT NULL,
  source_commit TEXT NOT NULL CHECK(length(source_commit) = 40),
  target_project_id TEXT NOT NULL,
  target_project_name TEXT NOT NULL,
  expected_target_revision INTEGER CHECK(expected_target_revision > 0),
  actor_principal_id TEXT NOT NULL REFERENCES remote_principals(id),
  status TEXT NOT NULL CHECK(status IN ('staging','published','failed')),
  cursor INTEGER NOT NULL DEFAULT 0 CHECK(cursor >= 0),
  total_items INTEGER NOT NULL CHECK(total_items >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  published_at TEXT,
  error TEXT,
  authentication_method TEXT NOT NULL DEFAULT 'legacy_unknown' CHECK(authentication_method IN ('owner_session', 'agent_token', 'worker_token', 'installation_token', 'none', ${IMPORT_METHOD}, 'legacy_unknown')),
  UNIQUE(source_id, source_commit, plan_hash, target_project_id),
  CHECK((authentication_method = ${IMPORT_METHOD}) = (actor_principal_id = ${ID}))
)`,
});
/**
 * The columns of each rebuilt table, in their order; the copy names them all.
 * `remote_principals` and `knowledge_import_batches` have a text key, so
 * their implicit rowid is copied too; `knowledge_history.id` is its rowid.
 * The step refuses a table whose columns are not exactly these.
 */
const COLUMNS: Readonly<Record<RebuiltTable, readonly string[]>> = Object.freeze({
  remote_principals: ["id", "kind", "status"],
  knowledge_history: ["id", "project_id", "record_kind", "record_id", "operation", "previous_json", "principal_id", "authentication_method", "revision", "created_at"],
  knowledge_import_batches: ["id", "plan_id", "plan_hash", "source_id", "source_repository", "source_commit", "target_project_id", "target_project_name", "expected_target_revision",
    "actor_principal_id", "status", "cursor", "total_items", "created_at", "updated_at", "published_at", "error", "authentication_method"],
});
const IMPLICIT_ROWID: ReadonlySet<RebuiltTable> = new Set(["remote_principals", "knowledge_import_batches"]);

/**
 * The tables whose rows bind a principal to authority (a credential, grant,
 * role, delegation, membership, worker, lease, requester or provider
 * subject), with the columns that name the principal. From step 56 none of
 * them may name the reserved author; attribution columns (`created_by`,
 * history, import batches' `actor_principal_id`, Knowledge idempotency) are
 * not listed and may. The legacy
 * remote request's `requested_by` is its requester, the authority its replay
 * key and cancellation compare, as `test_run_requesters.principal_id` is.
 */
export const OPERATOR_AUTHORITY_COLUMNS: ReadonlyArray<readonly [table: string, columns: readonly string[]]> = Object.freeze([
  ["principal_credentials", ["principal_id"]],
  ["account_grants", ["account_id"]],
  ["knowledge_project_grants", ["principal_id"]],
  ["knowledge_role_bindings", ["principal_id"]],
  ["remote_principal_project_grants", ["principal_id"]],
  ["remote_workers", ["principal_id"]],
  ["runtime_delegations", ["principal_id", "sponsor_id"]],
  ["runtime_human_memberships", ["principal_id"]],
  ["authentication_provider_subjects", ["principal_id"]],
  ["reservations", ["principal_id"]],
  ["human_runtime_leases", ["principal_id"]],
  ["human_runtime_intents", ["principal_id"]],
  ["test_run_requesters", ["principal_id"]],
  ["human_test_run_requesters", ["principal_id"]],
  ["human_test_run_intents", ["principal_id"]],
  ["remote_verification_requests", ["requested_by"]],
] as const);

/**
 * Until this step (63) a request named its requester as authority over it.
 * From it on the requester is who submitted, and the local operator may: its
 * right is decided when the work is assigned.
 */
export const OPERATOR_SUBMITTER_VERSION = 63;
const SUBMITTER_TABLE = "remote_verification_requests";
/** The guards of {@link SUBMITTER_TABLE}, which that step retires. */
export const OPERATOR_SUBMITTER_GUARDS: readonly string[] = Object.freeze(["insert", "update"].map(event => `reserved_operator_${SUBMITTER_TABLE}_${event}`));

/** The refusals of the guard triggers, as SQLite reports them. */
export const OPERATOR_GUARD_MESSAGES = Object.freeze({
  exists: "the reserved operator principal exists once and is never replaced",
  immutable: "the reserved operator principal is immutable",
  deleted: "the reserved operator principal is never deleted",
  authority: "the reserved operator principal holds no authority",
});

/**
 * The step's guard triggers, in the order it creates them. Each refusal is
 * RAISE(ABORT), which no conflict clause can turn into IGNORE or REPLACE.
 *
 * - `reserved_operator_principal_insert`: an INSERT of the reserved ID while
 *   the row exists, or one naming its rowid, is refused before any conflict
 *   resolution, so `INSERT OR REPLACE`, `REPLACE INTO` and an upsert cannot
 *   delete and rewrite it (a REPLACE deletion fires no DELETE trigger).
 * - `reserved_operator_principal_update`: the row never changes, no other
 *   row becomes it, and no other row moves onto its rowid, so `UPDATE OR
 *   REPLACE` cannot delete it by a rowid conflict (a REPLACE deletion fires
 *   no DELETE trigger while `recursive_triggers` is off);
 *   `reserved_operator_principal_delete`: it is never deleted or revoked.
 * - `reserved_operator_<table>_insert|update`: no authority row names it.
 *
 * Like the other guards, these hold against application defects, not against
 * a raw rewrite of the file, `DROP TRIGGER` or a restore of an older database.
 */
export const operatorPrincipalTriggers: ReadonlyArray<{ name: string; sql: string }> = Object.freeze([
  { name: "reserved_operator_principal_insert", sql: `CREATE TRIGGER reserved_operator_principal_insert BEFORE INSERT ON remote_principals BEGIN SELECT RAISE(ABORT,'${OPERATOR_GUARD_MESSAGES.exists}') WHERE EXISTS(SELECT 1 FROM remote_principals WHERE id=${ID} AND (NEW.id=${ID} OR rowid=NEW.rowid)); END` },
  { name: "reserved_operator_principal_update", sql: `CREATE TRIGGER reserved_operator_principal_update BEFORE UPDATE ON remote_principals WHEN OLD.id=${ID} OR NEW.id=${ID} OR NEW.kind=${KIND} OR EXISTS(SELECT 1 FROM remote_principals WHERE id=${ID} AND rowid=NEW.rowid) BEGIN SELECT RAISE(ABORT,'${OPERATOR_GUARD_MESSAGES.immutable}'); END` },
  { name: "reserved_operator_principal_delete", sql: `CREATE TRIGGER reserved_operator_principal_delete BEFORE DELETE ON remote_principals WHEN OLD.id=${ID} BEGIN SELECT RAISE(ABORT,'${OPERATOR_GUARD_MESSAGES.deleted}'); END` },
  ...OPERATOR_AUTHORITY_COLUMNS.flatMap(([table, columns]) => ["INSERT", "UPDATE"].map(event => {
    const name = `reserved_operator_${table}_${event.toLowerCase()}`;
    return { name, sql: `CREATE TRIGGER ${name} BEFORE ${event} ON ${table} WHEN ${columns.map(column => `NEW.${column}=${ID}`).join(" OR ")} BEGIN SELECT RAISE(ABORT,'${OPERATOR_GUARD_MESSAGES.authority}'); END` };
  })),
]);

/** The fresh-installation initialization of the reserved row (run only on a fresh installation, before the table's triggers return). */
export const OPERATOR_PRINCIPAL_INSERT = `INSERT INTO remote_principals(id,kind,status) VALUES(${ID},${KIND},'active')`;

/** The rebuild of one table: every column copied as it is. */
const rebuildOf = (table: RebuiltTable, definition: string = OPERATOR_TABLE_DEFINITIONS[table], where = "") => ({
  table, columns: COLUMNS[table],
  statements: rebuildStatements(table, "_s56", definition, [...(IMPLICIT_ROWID.has(table) ? ["rowid"] : []), ...COLUMNS[table]].map(column => [column, column] as const), where),
});
/**
 * `sql` is the complete text the step executes, in order, and the checksum
 * covers it. It is never executed as one script: the stored indexes and
 * triggers of the rebuilt tables are re-created between the rebuilds and the
 * guards from their own stored text, the watermark is restored exactly, and
 * the initialization row is inserted on a fresh installation only.
 */
export const operatorPrincipalMigration = {
  version: OPERATOR_PRINCIPAL_VERSION, name: "reserved-operator-principal",
  sql: [...OPERATOR_REBUILT_TABLES.flatMap(table => rebuildOf(table).statements), OPERATOR_PRINCIPAL_INSERT, ...operatorPrincipalTriggers.map(trigger => trigger.sql)]
    .map(statement => `${statement};`).join("\n"),
};
export const operatorPrincipalChecksum = createHash("sha256")
  .update(`${operatorPrincipalMigration.version}\0${operatorPrincipalMigration.name}\0${operatorPrincipalMigration.sql}`).digest("hex");

/** The step refused a principal that already holds the reserved ID. The message carries no stored value. */
export class OperatorCollisionError extends Error {
  readonly code = "operator_principal_collision";
  constructor() {
    super("operator_principal_collision: A principal already holds the reserved operator ID; it is never converted or replaced, and nothing was changed.");
    this.name = "OperatorCollisionError";
  }
}

/** The step that created `remote_principals` (see the table versions of `schema-inspection.ts`). */
const REMOTE_PRINCIPALS_VERSION = 14;

/**
 * The principal holding the reserved ID that is not the reserved author, or
 * null. Below step 56 every such row is a collision, whatever its kind; from
 * 56 the table's CHECKs admit only the reserved author under that ID, so
 * anything else read here was written past them. Read-only; the kind and
 * status are returned as stored (their storage class unchecked) for a bounded
 * finding.
 *
 * A database recorded below step 14 (an empty one included) has no principals
 * table and so no collision. A database recorded at 14 or above without it,
 * or with a version that is not an integer, is corrupt: refused, never read
 * as free of a collision.
 */
export function operatorCollision(database: Database.Database): { kind: unknown; status: unknown } | null {
  const tables = new Set(database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('remote_principals','schema_migrations')").pluck().all() as string[]);
  const version = tables.has("schema_migrations") ? database.prepare("SELECT max(version) FROM schema_migrations").pluck().get() ?? 0 : 0;
  if (!Number.isSafeInteger(version)) throw new Error("The recorded schema version is malformed; the reserved operator ID cannot be checked.");
  if (!tables.has("remote_principals")) {
    if ((version as number) < REMOTE_PRINCIPALS_VERSION) return null;
    throw new Error("The principals table is missing from a schema that has it; the reserved operator ID cannot be checked.");
  }
  const row = database.prepare("SELECT kind,status FROM remote_principals WHERE id=? LIMIT 1").get(OPERATOR_PRINCIPAL_ID) as { kind: unknown; status: unknown } | undefined;
  if (!row) return null;
  if ((version as number) >= OPERATOR_PRINCIPAL_VERSION && row.kind === OPERATOR_PRINCIPAL_KIND && row.status === "active") return null;
  return row;
}

/**
 * Rebuilds the step's tables with `definitions` (see `rebuildTables`) and
 * restores the exact `knowledge_history` watermark: the copy alone would leave
 * the highest copied ID, not the highest ever issued, and none for an empty
 * table. Its value and storage class stay as stored, above 2^53 too. `where`
 * may leave rows out; only the synthetic rewind uses it. `beforeTriggers` runs
 * before any trigger on the tables exists again. Exported for that rewind.
 */
export function rebuildOperatorTables(database: Database.Database, definitions: Readonly<Record<RebuiltTable, string>>,
  options: { beforeTriggers?: () => void; where?: Partial<Record<RebuiltTable, string>> } = {}): void {
  // Read as a 64-bit integer (BigInt), so a watermark above 2^53 is rebound exactly, as an INTEGER.
  const watermark = database.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_history'").safeIntegers(true).get() as { seq: unknown } | undefined;
  rebuildTables(database, "step-56", OPERATOR_REBUILT_TABLES.map(table => rebuildOf(table, definitions[table], options.where?.[table])), () => {
    database.prepare("DELETE FROM sqlite_sequence WHERE name IN ('knowledge_history','knowledge_history_s56')").run();
    if (watermark) database.prepare("INSERT INTO sqlite_sequence(name,seq) VALUES('knowledge_history',?)").run(watermark.seq);
    options.beforeTriggers?.();
  });
}

/**
 * Applies step 56 inside the ordered schema transaction (foreign keys off).
 * `fresh` is true only when that transaction began on an empty database.
 */
export function applyOperatorPrincipalMigration(database: Database.Database, fresh: boolean): void {
  // A direct call checks the step against the supported version, as initializeSchema's target does.
  schemaTarget(OPERATOR_PRINCIPAL_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=56").get()) return;
  if (!database.inTransaction || database.pragma("foreign_keys", { simple: true })) throw new Error("Migration 56 requires the ordered schema transaction with FK enforcement disabled.");
  if (operatorCollision(database)) throw new OperatorCollisionError();
  const present = database.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?");
  if (operatorPrincipalTriggers.some(guard => present.get(guard.name))) throw new Error("Migration 56 found its own guard before the step.");
  // A fresh installation's reserved row, before any trigger on the table exists again.
  rebuildOperatorTables(database, OPERATOR_TABLE_DEFINITIONS, { beforeTriggers: () => { if (fresh) database.exec(OPERATOR_PRINCIPAL_INSERT); } });
  for (const guard of operatorPrincipalTriggers) database.exec(guard.sql);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(56,?,?,?)")
    .run(new Date().toISOString(), operatorPrincipalMigration.name, operatorPrincipalChecksum);
}

/**
 * Validation from step 56 (see `validateDatabase`): the name of the first rule
 * a database breaks, or null. With a `complete` upgrade marker the reserved
 * row must exist, exactly as the initializations write it; with a `pending`
 * one it may be absent (the upgrade's act creates it) but is never anything
 * else. No authority row of that version names it. The table CHECKs, the history CHECK and
 * the guards' presence are the schema's and recognition's.
 */
export function operatorPrincipalViolation(database: Database.Database, marker: unknown, version: number): string | null {
  const rows = database.prepare("SELECT id,kind,status FROM remote_principals WHERE id=? OR kind=? LIMIT 2").all(OPERATOR_PRINCIPAL_ID, OPERATOR_PRINCIPAL_KIND) as Array<{ id: unknown; kind: unknown; status: unknown }>;
  if (rows.length > 1 || rows.some(row => row.id !== OPERATOR_PRINCIPAL_ID || row.kind !== OPERATOR_PRINCIPAL_KIND || row.status !== "active")) return "operator principal";
  if (marker === "complete" && rows.length !== 1) return "operator principal";
  for (const [table, columns] of OPERATOR_AUTHORITY_COLUMNS) {
    if (table === SUBMITTER_TABLE && version >= OPERATOR_SUBMITTER_VERSION) continue;
    if (database.prepare(`SELECT 1 FROM ${table} WHERE ${columns.map(column => `${column}=?`).join(" OR ")} LIMIT 1`).get(...columns.map(() => OPERATOR_PRINCIPAL_ID))) return "operator authority";
  }
  return null;
}
