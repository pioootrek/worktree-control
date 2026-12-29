import { REMOTE_COLUMNS_BEFORE, REMOTE_HISTORY_INDEXES, REMOTE_REBUILT_TABLES, remoteRegistrationFenceTriggers } from "../remote-registration-migration";
import { rebuildStatements, rebuildTables } from "../table-rebuild";
import { testRunOriginTriggers } from "../test-run-origin-migration";
import { claimCutoverTriggers } from "../claim-cutover-migration";
import { rmSync } from "node:fs";
import Sqlite from "better-sqlite3";
import { initializeSchema } from "../migrations";
import { OPERATOR_REBUILT_TABLES, OPERATOR_SUBMITTER_GUARDS, operatorPrincipalTriggers, rebuildOperatorTables } from "../operator-principal-migration";
import { securityTriggers } from "../security-fence-migration";
import { upgradeMarkerTriggers } from "../upgrade-marker-migration";
import { MAPPED_TABLES, projectMappingFenceTriggers, projectMappingTriggers } from "../mapping-structure-migration";
import { accountGrantsFenceTriggers, accountGrantsTriggers } from "../account-grants-migration";
import { fenceEpochTriggers } from "../fence-epoch-migration";
import { idempotencyFenceTriggers } from "../idempotency-fence-migration";
import { ownerContinuityFenceTriggers, ownerContinuityTriggers } from "../owner-continuity-migration";
import { roleRevisionFenceTriggers, roleRevisionTriggers } from "../role-revision-migration";
import { coordinationSessionFenceTriggers, coordinationSessionTriggers } from "../coordination-session-migration";
import { claimSlotFenceTriggers, claimSlotTriggers } from "../registration-claim-slot-migration";
import { securityTriggersAt } from "../security-coverage";
import type Database from "better-sqlite3";
import { rebuildTable } from "../verification-project-migration";

const WITHOUT_AUTHENTICATION_FACTOR_TABLES = `DROP TABLE authentication_session_evidence;
  DROP TABLE authentication_factor_receipts; DROP TABLE authentication_factor_budgets; DROP TABLE authentication_factor_contexts;
  DROP TABLE authentication_passkey_staged; DROP TABLE authentication_passkey_trust; DROP TABLE authentication_totp_steps;
  DROP TABLE authentication_account_policies; DROP TABLE "authentication_ba_passkey"; DROP TABLE "authentication_ba_two_factor";`;

/**
 * Removes migration 38 from a current test database so it can be rewound to an
 * older schema. Its tables are refused before their migration, like any
 * partial provider schema.
 */
export const WITHOUT_AUTHENTICATION_PROVIDER_STORAGE = `DROP TABLE authentication_provider_subjects;
  DROP TABLE "authentication_ba_session"; DROP TABLE "authentication_ba_account";
  DROP TABLE "authentication_ba_verification"; DROP TABLE "authentication_ba_user";
  DELETE FROM schema_migrations WHERE version >= 38;`;

const definitions = new Map<number, ReadonlyMap<string, string>>();
/** The text of the tables a rewind rebuilds, after their names, as a build of `target` writes it; from a fresh reference database. */
function definitionsAt<Table extends string>(target: number, tables: readonly Table[]): Record<Table, string> {
  let known = definitions.get(target);
  if (!known) {
    const reference = new Sqlite(":memory:");
    try {
      initializeSchema(reference, true, undefined, { target });
      known = new Map((reference.prepare("SELECT name,sql FROM sqlite_master WHERE type='table'").all() as Array<{ name: string; sql: string }>).map(row => [row.name, row.sql.slice(row.sql.indexOf("("))]));
      definitions.set(target, known);
    } finally { reference.close(); }
  }
  return Object.fromEntries(tables.map(table => [table, known.get(table)!])) as Record<Table, string>;
}

/** Runs a rewind that rebuilds tables: in the caller's transaction, or in one of its own with foreign keys off. */
function rebuilding(database: Database.Database, rewind: () => void): void {
  if (database.inTransaction) { rewind(); return; }
  const foreignKeys = database.pragma("foreign_keys", { simple: true });
  database.pragma("foreign_keys=OFF");
  try { database.transaction(rewind).immediate(); } finally { database.pragma(`foreign_keys=${foreignKeys ? "ON" : "OFF"}`); }
}

/**
 * Removes step 64 from a synthetic fixture; a no-op below it. A fixture that
 * holds an import origin has no step-63 form and is refused.
 */
export function rewindKnowledgeImportOrigins(database: Database.Database): void {
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=64").get()) return;
  if (database.prepare("SELECT 1 FROM knowledge_import_origins LIMIT 1").get()) throw new Error("A fixture with import origins cannot be rewound below step 64.");
  database.exec("DROP TABLE knowledge_import_origins; DELETE FROM schema_migrations WHERE version=64");
}

/**
 * Removes step 63 (and 64 above it) from a synthetic fixture; a no-op below it. The rebuilt
 * tables get their step-62 text back by the step's own rebuild, and the two
 * retired guards return. A fixture that holds a registration, a request for a
 * project or one of the local operator has no step-62 form and is refused.
 */
export function rewindRemoteRegistrations(database: Database.Database): void {
  rewindKnowledgeImportOrigins(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=63").get()) return;
  if (database.prepare(`SELECT 1 FROM remote_worker_projects UNION ALL SELECT 1 FROM remote_workers WHERE generation>0
    UNION ALL SELECT 1 FROM remote_verification_requests WHERE project_id IS NOT NULL OR idempotency_key IS NULL OR requested_by='operator'
    UNION ALL SELECT 1 FROM remote_verification_attempts WHERE worker_generation IS NOT NULL LIMIT 1`).get()) {
    throw new Error("A fixture with worker registrations or their requests cannot be rewound below step 63.");
  }
  const older = definitionsAt(62, REMOTE_REBUILT_TABLES);
  rebuilding(database, () => {
    for (const trigger of remoteRegistrationFenceTriggers) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    database.exec("DROP TABLE remote_worker_projects");
    // The rebuild below restores the indexes it finds, and these name columns that step 62 does not have.
    for (const index of Object.keys(REMOTE_HISTORY_INDEXES)) database.exec(`DROP INDEX ${index}`);
    rebuildTables(database, "step-62", REMOTE_REBUILT_TABLES.map(table => {
      const columns = REMOTE_COLUMNS_BEFORE[table];
      return {
        table, columns: [...columns, ...{ remote_workers: ["account_id", "generation", "registered_at", "registered_by"], remote_verification_requests: ["identity_project_id"], remote_verification_attempts: ["worker_generation"] }[table]],
        statements: rebuildStatements(table, "_s62", older[table], ["rowid", ...columns]
          .map(column => [column, table === "remote_verification_requests" && column === "project_id" ? "identity_project_id" : column] as const)),
      };
    }));
    for (const guard of operatorPrincipalTriggers) if (OPERATOR_SUBMITTER_GUARDS.includes(guard.name)) database.exec(guard.sql);
    database.exec("DELETE FROM schema_migrations WHERE version=63");
  });
}

/**
 * Removes step 60 (and 61 to 64 above it) from a synthetic fixture; a no-op below it. Its triggers go
 * first, then its tables (the indexes go with the slot table), with any slots
 * in them: nothing refers to a slot, and the registrations they name stay.
 */
export function rewindClaimSlots(database: Database.Database): void {
  rewindRemoteRegistrations(database);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=62").get()) {
    for (const trigger of testRunOriginTriggers) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    database.exec("DROP TABLE test_run_origins; DELETE FROM schema_migrations WHERE version=62");
  }
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=60").get()) return;
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=61").get()) {
    for (const trigger of claimCutoverTriggers) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    database.exec("DROP INDEX IF EXISTS claim_audit_history; DROP TABLE registration_claim_observations; DELETE FROM schema_migrations WHERE version=61");
  }
  for (const trigger of [...claimSlotTriggers, ...claimSlotFenceTriggers]) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
  database.exec("DROP TABLE registration_claim_slots; DROP TABLE registration_claim_floor; DELETE FROM schema_migrations WHERE version=60");
}

/**
 * Removes step 59 (and 60 above it) from a synthetic fixture; a no-op below it. Its triggers go
 * first, then its table, with any sessions in it: nothing else refers to one.
 */
export function rewindCoordinationSessions(database: Database.Database): void {
  rewindClaimSlots(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=59").get()) return;
  for (const trigger of [...coordinationSessionTriggers, ...coordinationSessionFenceTriggers]) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
  database.exec("DROP TABLE coordination_sessions; DELETE FROM schema_migrations WHERE version=59");
}

/**
 * Removes step 58 (and 59 above it) from a synthetic fixture; a no-op below it. Its triggers go
 * first (those on `account_grants` included), then its table. The revisions
 * are derived from the grants, which stay as step 57 has them, so a fixture
 * with grants or revisions can be rewound.
 */
export function rewindRoleRevisions(database: Database.Database): void {
  rewindCoordinationSessions(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=58").get()) return;
  for (const trigger of [...roleRevisionTriggers, ...roleRevisionFenceTriggers]) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
  database.exec("DROP TABLE role_revisions; DELETE FROM schema_migrations WHERE version=58");
}

/**
 * Removes step 57 (and 58 above it) from a synthetic fixture; a no-op below it. Its triggers go
 * first, then its two tables (a fresh installation's record goes with them).
 * A fixture whose owners an upgrade converted cannot be rewound (its owner
 * accounts and sessions would no longer be what step 56 allows) and is refused.
 */
export function rewindOwnerContinuity(database: Database.Database): void {
  rewindRoleRevisions(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=57").get()) return;
  if (database.prepare("SELECT 1 FROM owner_continuity_members LIMIT 1").get() || database.prepare("SELECT 1 FROM owner_continuity WHERE origin<>'fresh'").get()) {
    throw new Error("A fixture with converted owners cannot be rewound below step 57.");
  }
  for (const trigger of [...ownerContinuityTriggers, ...ownerContinuityFenceTriggers]) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
  database.exec("DROP TABLE owner_continuity_members; DROP TABLE owner_continuity; DELETE FROM schema_migrations WHERE version=57");
}

/**
 * Removes step 56 (and 57 above it) from a synthetic fixture; a no-op below it. Its guards are
 * dropped, the reserved operator row is left out of the copy (a DELETE would
 * fire the table's fence trigger) and the rebuilt tables get their step-55
 * text back, with every other row, index, trigger and the watermark kept by
 * the same rebuild the step uses. A fixture whose history, import batches or
 * content names the reserved author cannot be rewound and is refused.
 */
export function rewindOperatorPrincipal(database: Database.Database): void {
  rewindOwnerContinuity(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=56").get()) return;
  if (database.prepare("SELECT 1 FROM knowledge_history WHERE principal_id='operator' LIMIT 1").get()) throw new Error("A fixture with operator history cannot be rewound below step 56.");
  // A batch by the reserved author records local_lock, which the step-55 table refuses.
  if (database.prepare("SELECT 1 FROM knowledge_import_batches WHERE actor_principal_id='operator' LIMIT 1").get()) throw new Error("A fixture with operator import batches cannot be rewound below step 56.");
  const older = definitionsAt(55, OPERATOR_REBUILT_TABLES);
  rebuilding(database, () => {
    for (const guard of operatorPrincipalTriggers) database.exec(`DROP TRIGGER IF EXISTS ${guard.name}`);
    rebuildOperatorTables(database, older, { where: { remote_principals: "id<>'operator'" } });
    database.exec("DELETE FROM schema_migrations WHERE version=56");
    if (database.prepare("PRAGMA foreign_key_check").get()) throw new Error("The rewound fixture still references the reserved operator author.");
  });
}

/**
 * Removes step 55 (and 56 above it) from a synthetic fixture; a no-op below it. Its triggers are
 * dropped; the table and its rows stay as step 54 has them.
 */
export function rewindIdempotencyFence(database: Database.Database): void {
  rewindOperatorPrincipal(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=55").get()) return;
  for (const trigger of idempotencyFenceTriggers) database.exec(`DROP TRIGGER ${trigger.name}`);
  database.exec("DELETE FROM schema_migrations WHERE version=55");
}

/**
 * Removes step 54 (and 55 above it) from a synthetic fixture; a no-op below it. Every replaced
 * fence trigger gets its historical definition back, exactly as step 53 has it.
 * A trigger a fixture already removed with its table stays absent, as the
 * earlier rewinds leave it.
 */
export function rewindFenceEpoch(database: Database.Database): void {
  rewindIdempotencyFence(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=54").get()) return;
  const historical = new Map(securityTriggersAt(53).map(trigger => [trigger.name, trigger.sql]));
  const present = database.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND name=?");
  for (const trigger of fenceEpochTriggers) {
    if (present.get(trigger.name)) database.exec(`DROP TRIGGER ${trigger.name}; ${historical.get(trigger.name)!}`);
  }
  database.exec("DELETE FROM schema_migrations WHERE version=54");
}

/** Removes step 53 (and 54 and 55 above it) from a synthetic fixture; a no-op below it. Its indexes go with its table. */
export function rewindOperationIdempotency(database: Database.Database): void {
  rewindFenceEpoch(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=53").get()) return;
  database.exec("DROP TABLE operation_idempotency; DELETE FROM schema_migrations WHERE version=53");
}

/** Removes step 52 (and 53 to 55 above it) from a synthetic fixture; a no-op below it. Its triggers and indexes go with its table. */
export function rewindAccountGrants(database: Database.Database): void {
  rewindOperationIdempotency(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=52").get()) return;
  for (const trigger of [...accountGrantsTriggers, ...accountGrantsFenceTriggers]) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
  database.exec("DROP TABLE account_grants; DELETE FROM schema_migrations WHERE version=52");
}

/**
 * Removes step 51 (and 52 to 55 above it) from a synthetic fixture; a no-op below it. The
 * triggers go first (the added columns cannot be dropped while a trigger names
 * them); dropping a column fires no trigger and restores the table's earlier
 * CREATE text exactly.
 */
export function rewindProjectMapping(database: Database.Database): void {
  rewindAccountGrants(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=51").get()) return;
  for (const trigger of [...projectMappingTriggers, ...projectMappingFenceTriggers]) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
  database.exec("DROP TABLE project_mapping_journal; DROP TABLE project_mapping_clock");
  for (const table of MAPPED_TABLES) {
    for (const column of ["mapping_version", "incarnation", "parent_project_id"]) database.exec(`ALTER TABLE ${table} DROP COLUMN ${column}`);
  }
  database.exec("DELETE FROM schema_migrations WHERE version=51");
}

/** Removes step 50 (and 51 to 55 above it) from a synthetic fixture; a no-op below it. */
export function rewindUpgradeMarker(database: Database.Database): void {
  rewindProjectMapping(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=50").get()) return;
  for (const trigger of upgradeMarkerTriggers) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
  database.exec("DROP TABLE upgrade_marker; DELETE FROM schema_migrations WHERE version=50");
}

/** Only synthetic fixture databases; production migrations and checksums stay immutable. */
export function rewindHumanConfiguration(database: Database.Database): void {
  rewindUpgradeMarker(database);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=49").get()) {
    for(const trigger of securityTriggers) database.exec(`DROP TRIGGER IF EXISTS ${trigger.name}`);
    database.exec("DROP TABLE security_checkpoint; DELETE FROM schema_migrations WHERE version=49");
    // A synthetic older release never owned an external witness. This helper is
    // fixture construction only; production restore never removes that evidence.
    if(database.name!==":memory:")rmSync(`${database.name}.security`,{recursive:true,force:true});
  }
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=48").get()) return;
  database.exec("ALTER TABLE human_runtime_intents DROP COLUMN configuration_context_json; ALTER TABLE human_runtime_intents DROP COLUMN configuration_bound; DELETE FROM schema_migrations WHERE version=48");
  rebuildTable(database, "runtime_human_memberships", "BETWEEN 1 AND 6", "BETWEEN 1 AND 4");
}
/** Remove schema47 job attribution before earlier synthetic fixture rewinds. */
export function rewindHumanTestRuns(database: Database.Database): void {
  rewindHumanConfiguration(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=47").get()) return;
  database.exec("DROP TABLE human_test_run_intents; DROP TABLE human_test_run_requesters; ALTER TABLE test_runs DROP COLUMN provider_bound; DELETE FROM schema_migrations WHERE version=47");
  rebuildTable(database, "runtime_human_memberships", "BETWEEN 1 AND 4", "BETWEEN 1 AND 3");
}
export function rewindHumanRuntime(database: Database.Database): void {
  rewindHumanTestRuns(database);
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=46").get()) return;
  database.exec("DROP TABLE human_runtime_intents; DROP TABLE human_runtime_leases; ALTER TABLE reservations DROP COLUMN provider_bound; DELETE FROM schema_migrations WHERE version=46");
  rebuildTable(database, "runtime_human_memberships", "CHECK(role IN ('reader','operator'))", "CHECK(role='reader')");
  // Synthetic fixtures use empty memberships. Restore the exact original CHECK.
  const sql = (database.prepare("SELECT sql FROM sqlite_master WHERE name='runtime_human_memberships'").get() as {sql:string}).sql;
  const start = sql.indexOf("CHECK(json_valid(permissions_json)"), end = sql.indexOf(",\n  revision", start);
  if (start < 0 || end < 0) throw new Error("Unknown membership fixture shape");
  rebuildTable(database, "runtime_human_memberships", sql.slice(start, end), `CHECK(permissions_json='["projects:read"]')`);
}
export function rewindGodotWeb(database: Database.Database): void {
  rewindHumanRuntime(database);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=45").get()) {
    database.exec("DROP TABLE runtime_human_memberships; DELETE FROM schema_migrations WHERE version=45");
  }
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=44").get()) {
    database.exec("DROP TABLE test_run_requesters; DELETE FROM schema_migrations WHERE version=44");
  }
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version=43").get()) return;
  database.transaction(() => {
    database.exec("ALTER TABLE projects DROP COLUMN godot_web_json; DELETE FROM schema_migrations WHERE version=43");
  }).immediate();
}

/** Only for synthetic old-schema fixtures: an empty current schema, rewound to 39. */
export function rewindAuthenticationFactors(database: Database.Database): void {
  rewindGodotWeb(database);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=42").get()) {
    const foreignKeys = database.pragma("foreign_keys", { simple: true });
    database.pragma("foreign_keys=OFF");
    try {
      database.transaction(() => {
        rebuildTable(database, "remote_principals", "CHECK(kind IN ('owner', 'agent', 'worker', 'installation', 'human'))", "CHECK(kind IN ('owner', 'agent', 'worker', 'installation'))");
        database.exec("DELETE FROM schema_migrations WHERE version=42");
      }).immediate();
    } finally { database.pragma(`foreign_keys=${foreignKeys ? "ON" : "OFF"}`); }
  }
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version = 41").get()) database.exec("DROP TABLE authentication_session_issuance; DELETE FROM schema_migrations WHERE version = 41;");
  if (!database.prepare("SELECT 1 FROM schema_migrations WHERE version = 40").get()) return;
  database.exec(`${WITHOUT_AUTHENTICATION_FACTOR_TABLES}
    ALTER TABLE "authentication_ba_user" DROP COLUMN "twoFactorEnabled";
    DELETE FROM schema_migrations WHERE version = 40;`);
}

/** Only for synthetic old-schema fixtures; old rows cannot contain the new method. */
export function rewindProviderSessionHistory(database: Database.Database): void {
  rewindAuthenticationFactors(database);
  rebuildTable(database, "knowledge_history",
    "CHECK(authentication_method IN ('owner_session', 'agent_token', 'worker_token', 'installation_token', 'none', 'provider_session'))",
    "CHECK(authentication_method IN ('owner_session', 'agent_token', 'worker_token', 'installation_token', 'none'))");
  database.exec("DELETE FROM schema_migrations WHERE version = 39");
}
