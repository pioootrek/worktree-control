import { knowledgeImportOriginChecksum, knowledgeImportOriginMigration } from "./knowledge-import-origin-migration";
import { REMOTE_HISTORY_INDEXES, REMOTE_REBUILT_TABLES, REMOTE_REGISTRATION_VERSION, remoteRegistrationChecksum, remoteRegistrationMigration } from "./remote-registration-migration";
import { testRunOriginMigration, testRunOriginChecksum } from "./test-run-origin-migration";
import { claimAuditIndex, claimCutoverChecksum, claimCutoverMigration } from "./claim-cutover-migration";
import { securityFenceMigration, securityFenceChecksum } from "./security-fence-migration";
import { upgradeMarkerMigration, upgradeMarkerChecksum } from "./upgrade-marker-migration";
import { schemaTriggersAt } from "./security-coverage";
import { PROJECT_MAPPING_COLUMN_SUFFIX, PROJECT_MAPPING_VERSION, projectMappingChecksum, projectMappingMigration } from "./mapping-structure-migration";
import { accountGrantsChecksum, accountGrantsMigration } from "./account-grants-migration";
import { operationIdempotencyChecksum, operationIdempotencyMigration } from "./operation-idempotency-migration";
import { fenceEpochChecksum, fenceEpochMigration } from "./fence-epoch-migration";
import { idempotencyFenceChecksum, idempotencyFenceMigration } from "./idempotency-fence-migration";
import { OPERATOR_IMPORT_METHOD, OPERATOR_PRINCIPAL_VERSION, OPERATOR_REBUILT_TABLES, operatorPrincipalChecksum, operatorPrincipalMigration } from "./operator-principal-migration";
import { ownerContinuityChecksum, ownerContinuityMigration } from "./owner-continuity-migration";
import { roleRevisionChecksum, roleRevisionMigration } from "./role-revision-migration";
import { coordinationSessionChecksum, coordinationSessionMigration } from "./coordination-session-migration";
import { claimSlotChecksum, claimSlotMigration } from "./registration-claim-slot-migration";
import { humanConfigurationMigration, humanConfigurationChecksum } from "./human-configuration-migration";
import { humanTestRunMigration, humanTestRunChecksum } from "./human-test-run-migration";
import { humanRuntimeMigration, humanRuntimeChecksum } from "./human-runtime-migration";
import { runtimeMembershipMigration, runtimeMembershipChecksum } from "./runtime-membership-migration";
import { testRunRequesterMigration, testRunRequesterChecksum } from "./test-run-requester-migration";
import { humanPrincipalMigration, humanPrincipalChecksum } from "./human-principal-migration";
import { knowledgeRoleMigration, knowledgeRoleChecksum } from "./knowledge-role-migration";
import { runtimeAccessMigration, runtimeAccessChecksum } from "./runtime-access-migration";
import { configurationRevisionMigration, configurationRevisionChecksum } from "./configuration-revision-migration";
import { providerSessionHistoryMigration, providerSessionHistoryChecksum } from "./provider-session-history-migration";
import { authenticationFactorMigration, authenticationFactorChecksum } from "./authentication-factor-migration";
import { authenticationProviderMigration, authenticationProviderChecksum } from "./authentication-provider-migration";
import { authenticationSessionIssuanceMigration, authenticationSessionIssuanceChecksum } from "./authentication-session-issuance-migration";
import { devVaultMigration, devVaultChecksum } from "./dev-vault-migration";
import { godotWebMigration, godotWebChecksum } from "./godot-web-migration";
import { remoteConnectionMigration, remoteConnectionChecksum } from "./remote-connection-migration";
import Database from "better-sqlite3";
import { verificationProjectChecksum, verificationProjectMigration } from "./verification-project-migration";
import { telemetryChecksum, telemetryMigration } from "./test-summary-migration";
import { testPresetTimeoutMigration, testPresetTimeoutChecksum } from "./test-preset-timeout-migration";
import { taskCurrentStateMigration, taskCurrentStateChecksum } from "./task-current-state-migration";
import { initializeSchema } from "./migrations";

import { registryChecksum, registryMigration, schemaTarget } from "./migration-registry";
export { SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
export interface SchemaInspection { version: number; fresh: boolean }
type Column = { name: string; type: string; notnull: number; dflt_value: string | null; pk: number };
type ForeignKey = { table: string; from: string; to: string; on_delete: string; on_update: string };

// Historical installations may already have tables from the bootstrap DDL. Require
// them only after their introducing migration, but validate any that are present.
// A table introduced above the inspection ceiling is unknown at that ceiling.
const tableVersions: Record<string, number> = {
  knowledge_import_origins: 64,
  remote_worker_projects: 63,
  test_run_origins: 62,
  registration_claim_observations: 61, registration_claim_floor: 60, registration_claim_slots: 60,
  coordination_sessions: 59,
  role_revisions: 58,
  owner_continuity: 57, owner_continuity_members: 57,
  operation_idempotency: 53,
  account_grants: 52,
  project_mapping_clock: 51, project_mapping_journal: 51,
  upgrade_marker: 50,
  security_checkpoint: 49,
  human_test_run_requesters: 47, human_test_run_intents: 47,
  human_runtime_leases: 46, human_runtime_intents: 46,
  runtime_human_memberships: 45,
  test_run_requesters: 44,
  authentication_ba_two_factor: 40, authentication_ba_passkey: 40, authentication_account_policies: 40,
  authentication_totp_steps: 40, authentication_passkey_trust: 40, authentication_passkey_staged: 40,
  authentication_factor_contexts: 40, authentication_factor_budgets: 40, authentication_factor_receipts: 40,
  authentication_session_evidence: 40, authentication_session_issuance: 41,
  authentication_ba_user: 38, authentication_ba_session: 38, authentication_ba_account: 38,
  authentication_ba_verification: 38, authentication_provider_subjects: 38,
  runtime_delegations: 36, runtime_credential_scopes: 36,
  knowledge_role_bindings: 35,
  dev_environment_vaults: 34,
  remote_verification_cancellations: 32, remote_verification_reports: 32, remote_worker_receipts: 32,
  schema_migrations: 1, projects: 1, reservations: 1, audit_events: 1,
  controller_settings: 5, controller_audit_events: 5, worktree_storage_samples: 6,
  test_run_summaries: 29, test_summary_coverage: 29,
  test_runs: 10, remote_principals: 14, remote_project_identities: 14,
  remote_workers: 14, remote_principal_project_grants: 14, remote_worker_project_grants: 14,
  remote_verification_requests: 14, remote_verification_attempts: 15,
  principal_credentials: 17, knowledge_projects: 17, knowledge_project_grants: 17,
  knowledge_project_runtime_links: 17, knowledge_threads: 19, knowledge_replies: 19,
  knowledge_tasks: 19, knowledge_relations: 19, knowledge_history: 19,
  knowledge_idempotency: 19, knowledge_memories: 20, knowledge_attachments: 21,
  knowledge_import_batches: 22, knowledge_import_staging: 22, knowledge_import_sources: 22,
};
const columnVersions: Record<string, number> = {
  "projects.parent_project_id": 51, "projects.incarnation": 51, "projects.mapping_version": 51,
  "remote_project_identities.parent_project_id": 51, "remote_project_identities.incarnation": 51, "remote_project_identities.mapping_version": 51,
  "human_runtime_intents.configuration_context_json": 48,
  "human_runtime_intents.configuration_bound": 48,
  "schema_migrations.name": 28, "schema_migrations.checksum": 28,
  "projects.tls_mode": 3, "projects.tls_key_path": 3, "projects.tls_cert_path": 3, "projects.tls_ca_path": 3,
  "reservations.maximum_expires_at": 4, "reservations.token_hash": 4, "reservations.idempotency_key": 4,
  "reservations.principal_id": 36, "reservations.credential_id": 36,
  "reservations.request_fingerprint": 36,
  "reservations.provider_bound": 46,
  "test_runs.provider_bound": 47,
  "projects.configuration_revision": 37,
  // Migration 13 explicitly supports the legacy lineage without launch_preset.
  "projects.launch_preset": 15, "projects.environment_json": 8,
  "projects.environment_profiles_json": 9, "projects.selected_environment_profile": 9,
  "projects.test_preset_timeouts_json": 31,
  "projects.godot_web_json": 43,
  "knowledge_tasks.current_state_json": 33,
  "projects.test_environment_profiles_json": 11, "projects.test_preset_profiles_json": 11,
  "test_runs.environment_mode": 11, "test_runs.environment_profile": 11,
  "test_runs.inherited_server_profile": 11, "test_runs.environment_variable_names_json": 11,
  "test_runs.telemetry_json": 29, "test_runs.source_json": 12, "knowledge_import_sources.target_revision": 23,
  "knowledge_import_batches.authentication_method": 26,
  "authentication_ba_user.twoFactorEnabled": 40,
};
const historicalLeaseCheck = "(kind='human'andexpires_atisnull)or(kind='agent'andexpires_atisnotnull)";
interface TableShape { columns: Column[]; foreignKeys: ForeignKey[]; checks: string[]; uniqueKeys: string[]; indexes: string[]; exactIndexes: string[] }
// Tables from migration 38 on are never in bootstrap DDL; their explicit indexes are part of the contract.
const STRICT_TABLES_FROM = 38;
// Tables and fence triggers from migration 50 on must also match their reference
// CREATE text byte for byte. SQLite stores that text as the step executed it
// (normalising only the leading keywords), and only our own step creates these
// objects, so no normalisation is needed; normalizedSql would also fold the case
// and whitespace inside string literals such as CHECK(state IN ('pending',...)).
const EXACT_FROM = 50;
/**
 * Columns that a step from EXACT_FROM on adds to an older table. The table's
 * text as a whole was shaped by earlier, released steps and stays under the
 * released comparison, but these columns are recognised exactly, without
 * changing how older columns are recognised:
 * - a column whose `columnVersions` entry is EXACT_FROM or later must not exist
 *   before that version (the released rule applies only to tables from
 *   STRICT_TABLES_FROM on) and must carry the reference's default as well as
 *   its type, nullability and key (the released comparison skips defaults);
 * - from the version on, the table's CREATE text must end with exactly the
 *   text the step appended (its definitions, with their CHECKs and foreign key).
 */
const exactColumnSuffixes: Record<string, { version: number; suffix: string }> = {
  projects: { version: PROJECT_MAPPING_VERSION, suffix: PROJECT_MAPPING_COLUMN_SUFFIX },
  remote_project_identities: { version: PROJECT_MAPPING_VERSION, suffix: PROJECT_MAPPING_COLUMN_SUFFIX },
};
/**
 * Older tables that a step from EXACT_FROM on rebuilds whole, with the step:
 * from that version on, the table's CREATE text must equal the reference
 * byte for byte (the step writes one canonical text whatever the earlier
 * lineage was); below it, the released comparison applies and nothing the
 * step introduces may appear yet.
 */
const exactRebuilds: Record<string, number> = Object.fromEntries([
  ...OPERATOR_REBUILT_TABLES.map(table => [table, OPERATOR_PRINCIPAL_VERSION]), ...REMOTE_REBUILT_TABLES.map(table => [table, REMOTE_REGISTRATION_VERSION]),
]);
/**
 * Step 63 changes the columns of the tables it rebuilds. Below it they are
 * compared with the schema right before it, whatever the ceiling, so nothing
 * the step introduces is accepted early.
 */
const remoteRebuilt: ReadonlySet<string> = new Set(REMOTE_REBUILT_TABLES);
const referenceCeiling = (table: string, version: number, ceiling: number) =>
  remoteRebuilt.has(table) && version < REMOTE_REGISTRATION_VERSION ? Math.min(ceiling, REMOTE_REGISTRATION_VERSION - 1) : ceiling;
/**
 * The step-56 constraints, normalised, as the released comparison sees them
 * below step 56: the operator checks of `remote_principals`, the pairing
 * checks of `knowledge_history` and `knowledge_import_batches` (whose text has
 * no leading field), the two local methods in the history's method list and
 * the offline method in the batches' list.
 */
const operatorOnlyCheck = (table: string, check: string) => (table === "remote_principals" && check.includes("'operator'") && !check.startsWith("kindin("))
  || (table === "knowledge_history" && check.startsWith("(authentication_methodin("))
  || (table === "knowledge_import_batches" && check.startsWith("(authentication_method="));
const LOCAL_METHODS_SQL = ",'local_socket','local_lock'";
const IMPORT_METHOD_SQL = `,'${OPERATOR_IMPORT_METHOD}'`;
// Released recognition below EXACT_FROM: whitespace removed and lowercased, literals included.
const normalizedSql = (sql: string) => sql.replace(/\s+/g, "").toLowerCase();
const knownTables = (ceiling: number) => Object.fromEntries(Object.entries(tableVersions).filter(([, introduced]) => introduced <= ceiling));
function explicitIndexes(database: Database.Database, table: string): string[] {
  return (database.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL").all(table) as Array<{ sql: string }>)
    .map(({ sql }) => normalizedSql(sql)).sort();
}
function exactIndexes(database: Database.Database, table: string): string[] {
  return (database.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND tbl_name=? AND sql IS NOT NULL ORDER BY name").all(table) as Array<{ sql: string }>).map(({ sql }) => sql);
}
function checks(sql: string): string[] {
  const result: string[] = [];
  const start = /CHECK\s*\(/gi;
  while (start.exec(sql)) {
    let depth = 1;
    let end = start.lastIndex;
    let quoted = false;
    for (; end < sql.length && depth; end++) {
      const character = sql[end];
      if (character === "'") { if (quoted && sql[end + 1] === "'") { end++; continue; } quoted = !quoted; }
      if (!quoted) { if (character === "(") depth++; if (character === ")") depth--; }
    }
    if (depth) refuse();
    result.push(sql.slice(start.lastIndex, end - 1).replace(/\s+/g, "").toLowerCase());
    start.lastIndex = end;
  }
  return result;
}
function uniqueKeys(database: Database.Database, table: string): string[] {
  const indexes = database.prepare(`PRAGMA index_list("${table}")`).all() as Array<{ name: string; unique: number; partial: number }>;
  return indexes.filter(x => x.unique && !x.partial).map(x => {
    const name = x.name.replaceAll('"', '""');
    return (database.prepare(`PRAGMA index_info("${name}")`).all() as Array<{ name: string }>).map(c => c.name).join(",");
  });
}
const references = new Map<number, Map<string, TableShape & { sql: string }>>();
function knownStructure(ceiling: number): Map<string, TableShape & { sql: string }> {
  const cached = references.get(ceiling);
  if (cached) return cached;
  const database = new Database(":memory:");
  try {
    initializeSchema(database, undefined, undefined, { target: ceiling });
    const reference = new Map(Object.keys(knownTables(ceiling)).map(table => [table, {
      columns: database.prepare(`PRAGMA table_info("${table}")`).all() as Column[],
      foreignKeys: database.prepare(`PRAGMA foreign_key_list("${table}")`).all() as ForeignKey[],
      checks: checks((database.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table) as {sql:string}).sql),
      uniqueKeys: uniqueKeys(database, table),
      indexes: explicitIndexes(database, table),
      exactIndexes: exactIndexes(database, table),
      sql: (database.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table) as {sql:string}).sql,
    }]));
    references.set(ceiling, reference);
    return reference;
  } finally { database.close(); }
}
const refusalText = (detail = "") => `Unsupported or unrecognized database schema${detail ? ` (${detail})` : ""}. Use a compatible release or inspect an isolated copy; the source was not migrated.`;
function refuse(detail = ""): never { throw new Error(refusalText(detail)); }
/**
 * {@link inspectSchema}'s refusal of a recorded migration whose name or checksum
 * is not this release's: another build, an edit and damage all look like this,
 * so it claims none of them. The text is that of every other refusal, with a
 * fixed reason and no stored value. Only the read-only opening of a live
 * database (`OwnedSqliteDatabase`) gives it a code of its own; every other
 * reader (backup, restore, rehearsal, transaction) treats it as any failure.
 */
export class SchemaHistoryMismatchError extends Error {
  constructor() { super(refusalText("migration checksum or name")); }
}

/**
 * Read-only recognition, before persistent PRAGMA, DDL or authentication setup.
 * `ceiling` (default `SUPPORTED_SCHEMA_VERSION`, validated with `schemaTarget`)
 * is the highest version recognised; a newer database is refused as unknown.
 */
export function inspectSchema(database: Database.Database, ceiling?: number): SchemaInspection {
  const maximum = schemaTarget(ceiling);
  const known = knownTables(maximum);
  if (database.pragma("application_id", {simple:true}) !== 0 || database.pragma("user_version", {simple:true}) !== 0) refuse();
  const objects = database.prepare("SELECT name, type FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' LIMIT 1025").all() as Array<{ name: string; type: string }>;
  if (objects.length > 1024) refuse("schema object limit");
  if (!objects.length) return { version: 0, fresh: true };
  if (!objects.some(x => x.type === "table" && x.name === "schema_migrations")) refuse();
  const registry = database.prepare("PRAGMA table_info(schema_migrations)").all() as Column[];
  if (![2, 4].includes(registry.length) || registry[0].name !== "version" || registry[0].type !== "INTEGER" || registry[0].pk !== 1 || registry[1].name !== "applied_at" || registry[1].type !== "TEXT" || registry[1].notnull !== 1) refuse();
  const migrations = database.prepare("SELECT version, applied_at FROM schema_migrations ORDER BY version LIMIT ?").all(maximum + 1) as Array<{ version: number; applied_at: string }>;
  if (!migrations.length || migrations.length > maximum || migrations.some((x, i) => x.version !== i + 1 || typeof x.applied_at !== "string" || !x.applied_at)) refuse();
  const version = migrations.length;
  if ((version >= 28) !== (registry.length === 4)) refuse("migration registry");
  if (version >= 28) {
    const entries = database.prepare("SELECT version, name, checksum FROM schema_migrations ORDER BY version").all() as Array<{version:number;name:string|null;checksum:string|null}>;
    if (entries.some(x => x.version < 28 ? x.name !== null || x.checksum !== null
      : x.version === 28 ? x.name !== registryMigration.name || x.checksum !== registryChecksum
      : x.version === 29 ? x.name !== telemetryMigration.name || x.checksum !== telemetryChecksum
      : x.version === 30 ? x.name !== verificationProjectMigration.name || x.checksum !== verificationProjectChecksum
      : x.version === 31 ? x.name !== testPresetTimeoutMigration.name || x.checksum !== testPresetTimeoutChecksum
      : x.version === 32 ? x.name !== remoteConnectionMigration.name || x.checksum !== remoteConnectionChecksum
      : x.version === 33 ? x.name !== taskCurrentStateMigration.name || x.checksum !== taskCurrentStateChecksum
      : x.version === 34 ? x.name !== devVaultMigration.name || x.checksum !== devVaultChecksum
      : x.version === 35 ? x.name !== knowledgeRoleMigration.name || x.checksum !== knowledgeRoleChecksum
      : x.version === 36 ? x.name !== runtimeAccessMigration.name || x.checksum !== runtimeAccessChecksum
      : x.version === 37 ? x.name !== configurationRevisionMigration.name || x.checksum !== configurationRevisionChecksum
      : x.version === 38 ? x.name !== authenticationProviderMigration.name || x.checksum !== authenticationProviderChecksum
      : x.version === 39 ? x.name !== providerSessionHistoryMigration.name || x.checksum !== providerSessionHistoryChecksum
      : x.version === 40 ? x.name !== authenticationFactorMigration.name || x.checksum !== authenticationFactorChecksum
      : x.version === 41 ? x.name !== authenticationSessionIssuanceMigration.name || x.checksum !== authenticationSessionIssuanceChecksum
      : x.version === 42 ? x.name !== humanPrincipalMigration.name || x.checksum !== humanPrincipalChecksum
      : x.version === 43 ? x.name !== godotWebMigration.name || x.checksum !== godotWebChecksum
      : x.version === 44 ? x.name !== testRunRequesterMigration.name || x.checksum !== testRunRequesterChecksum
      : x.version === 64 ? x.name !== knowledgeImportOriginMigration.name || x.checksum !== knowledgeImportOriginChecksum
      : x.version === 63 ? x.name !== remoteRegistrationMigration.name || x.checksum !== remoteRegistrationChecksum
      : x.version === 62 ? x.name !== testRunOriginMigration.name || x.checksum !== testRunOriginChecksum
      : x.version === 61 ? x.name !== claimCutoverMigration.name || x.checksum !== claimCutoverChecksum
      : x.version === 60 ? x.name !== claimSlotMigration.name || x.checksum !== claimSlotChecksum
      : x.version === 59 ? x.name !== coordinationSessionMigration.name || x.checksum !== coordinationSessionChecksum
      : x.version === 58 ? x.name !== roleRevisionMigration.name || x.checksum !== roleRevisionChecksum
      : x.version === 57 ? x.name !== ownerContinuityMigration.name || x.checksum !== ownerContinuityChecksum
      : x.version === 56 ? x.name !== operatorPrincipalMigration.name || x.checksum !== operatorPrincipalChecksum
      : x.version === 55 ? x.name !== idempotencyFenceMigration.name || x.checksum !== idempotencyFenceChecksum
      : x.version === 54 ? x.name !== fenceEpochMigration.name || x.checksum !== fenceEpochChecksum
      : x.version === 53 ? x.name !== operationIdempotencyMigration.name || x.checksum !== operationIdempotencyChecksum
      : x.version === 52 ? x.name !== accountGrantsMigration.name || x.checksum !== accountGrantsChecksum
      : x.version === 51 ? x.name !== projectMappingMigration.name || x.checksum !== projectMappingChecksum
      : x.version === 50 ? x.name !== upgradeMarkerMigration.name || x.checksum !== upgradeMarkerChecksum
      : x.version === 49 ? x.name !== securityFenceMigration.name || x.checksum !== securityFenceChecksum
      : x.version === 48 ? x.name !== humanConfigurationMigration.name || x.checksum !== humanConfigurationChecksum
      : x.version === 47 ? x.name !== humanTestRunMigration.name || x.checksum !== humanTestRunChecksum
      : x.version === 46 ? x.name !== humanRuntimeMigration.name || x.checksum !== humanRuntimeChecksum
      : x.version === 45 ? x.name !== runtimeMembershipMigration.name || x.checksum !== runtimeMembershipChecksum
      : true)) throw new SchemaHistoryMismatchError();
  }
  const tables = new Set(objects.filter(x => x.type === "table").map(x => x.name));
  if (objects.some(x => x.type === "view") || [...tables].some(x => !(x in known))) refuse();

  for (const [table, introduced] of Object.entries(known)) {
    if (!tables.has(table)) { if (version >= introduced) refuse(); continue; }
    if (introduced >= STRICT_TABLES_FROM && version < introduced) refuse(`${table} precedes its migration`);
    const expected = knownStructure(referenceCeiling(table, version, maximum)).get(table)!;
    const tableSql = (database.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table) as {sql:string}).sql;
    if (introduced >= EXACT_FROM && tableSql !== expected.sql) refuse(`shape of ${table}`);
    const rebuiltAt = exactRebuilds[table];
    if (rebuiltAt !== undefined && version >= rebuiltAt && tableSql !== expected.sql) refuse(`shape of ${table}`);
    const exactColumns = exactColumnSuffixes[table];
    if (exactColumns && version >= exactColumns.version && !tableSql.endsWith(exactColumns.suffix)) refuse(`columns of ${table}`);
    const columns = database.prepare(`PRAGMA table_info("${table}")`).all() as Column[];
    for (const column of columns) {
      if (table === "reservations" && column.name === "provider_bound" && version < 46) refuse("human lease marker precedes migration 46");
      if (table === "test_runs" && column.name === "provider_bound" && version < 47) refuse("human test marker precedes migration 47");
      const known = expected.columns.find(x => x.name === column.name);
      if (!known || known.type !== column.type || known.pk !== column.pk || known.notnull !== column.notnull) refuse();
      const since = columnVersions[`${table}.${column.name}`];
      if (since !== undefined && since >= EXACT_FROM && (version < since || known.dflt_value !== column.dflt_value)) refuse(`${table}.${column.name} precedes its migration or differs`);
      // A strict column may not appear before the migration that introduces it.
      if (introduced >= STRICT_TABLES_FROM && version < (columnVersions[`${table}.${column.name}`] ?? introduced)) refuse(`${table}.${column.name} precedes its migration`);
    }
    for (const column of expected.columns) {
      if (version >= (columnVersions[`${table}.${column.name}`] ?? introduced) && !columns.some(x => x.name === column.name)) refuse();
    }
    const actualChecks = checks((database.prepare("SELECT sql FROM sqlite_master WHERE name=?").get(table) as {sql:string}).sql);
    if (table === "remote_principals" && version < 42
      && (actualChecks.some(check => check.includes("'human'")) || database.prepare("SELECT 1 FROM remote_principals WHERE kind='human' LIMIT 1").get())) refuse("human principal precedes migration 42");
    // Step 56 rebuilds these tables: nothing it introduces may precede it.
    if (rebuiltAt !== undefined && version < rebuiltAt && actualChecks.some(check => check.includes("'operator'") || check.includes("'local_socket'") || check.includes("'local_lock'"))) {
      refuse(`${table} constraint precedes migration ${rebuiltAt}`);
    }
    // From step 56 its exact text, compared above, is the principal constraints.
    if (table === "remote_principals" && version < OPERATOR_PRINCIPAL_VERSION) {
      const kind = version >= 42 ? "kindin('owner','agent','worker','installation','human')" : "kindin('owner','agent','worker','installation')";
      if (actualChecks.length !== 2 || !actualChecks.includes("statusin('active','revoked')")
        || (!actualChecks.includes(kind) && !(version < 25 && actualChecks.includes("kindin('owner','agent','worker')")))) refuse("principal constraints");
    }
    const historicalLease = table === "reservations" && actualChecks.includes(historicalLeaseCheck);
    // A known historical expression must not hide additional, unknown CHECKs.
    if (historicalLease && (actualChecks.length !== (version >= 46 ? 3 : 2) || !actualChecks.includes("kindin('human','agent')"))) refuse("constraint in reservations: lease");
    for (let check of expected.checks) {
      if (version < OPERATOR_PRINCIPAL_VERSION && operatorOnlyCheck(table, check)) continue;
      if (table === "knowledge_history" && version < OPERATOR_PRINCIPAL_VERSION) check = check.replace(LOCAL_METHODS_SQL, "");
      if (table === "knowledge_import_batches" && version < OPERATOR_PRINCIPAL_VERSION) check = check.replace(IMPORT_METHOD_SQL, "");
      if (table === "runtime_human_memberships" && version === 47) check = check.replace("between1and6", "between1and4");
      if (table === "runtime_human_memberships" && version === 46) check = check.replace("between1and6", "between1and3");
      if (table === "runtime_human_memberships" && version < 46) {
        if (check.startsWith("role")) check = "role='reader'";
        if (check.startsWith("json_valid")) check = "permissions_json='[\"projects:read\"]'";
      }
      if (table === "projects" && version < 43) check = check.replace(",'godot-web'", "");
      if (table === "projects" && version < 30) check = check.replace(",'none'", "");
      if (table === "test_runs" && version < 30) check = check.replace(",'godot'", "");
      if (table === "remote_principals" && version < 42) check = check.replace(",'human'", "");
      if (table === "remote_principals" && version < 25) check = check.replace(",'installation'", "");
      if (table === "knowledge_history" && version < 39) check = check.replace(",'provider_session'", "");
      if (table === "knowledge_history" && version < 25) check = check.replace(",'installation_token','none'", "");
      if (table === "knowledge_history" && version < 20) check = check.replace(",'memory'", "").replace(",'approved','superseded'", "");
      const field = check.match(/^([a-z_]+?)(?:in\(|between|is|[<>=])/)?.[1];
      if (field && version < (columnVersions[`${table}.${field}`] ?? introduced)) continue;
      // The exact allowed principal CHECKs were validated above, including the
      // installation-aware bootstrap shape of pre-25 synthetic/legacy snapshots.
      if (table === "remote_principals" && field === "kind") continue;
      // Migration 4 added lease columns without rebuilding the expiry-only CHECK.
      // Recognize that exact historical shape (and the lineage without a CHECK);
      // validate active lease metadata through the application invariant below.
      if (table === "reservations" && check.startsWith("(")
        && (!actualChecks.some(x => x.startsWith("(")) || historicalLease)) continue;
      // Migration 11 added this column without a CHECK in upgraded installations.
      if (table === "test_runs" && field === "environment_mode" && !actualChecks.some(x => x.startsWith(field))) continue;
      // Earlier bootstrap DDL also supplied the migration-25 method set before
      // its registry entry. Preserve that recognized historical shape after 39.
      if (table === "knowledge_history" && field === "authentication_method" && version < 25
        && actualChecks.includes(expected.checks.find(x => x.startsWith(field))!.replace(",'provider_session'", "").replace(LOCAL_METHODS_SQL, ""))) continue;
      // Bootstrap may have supplied the latest constraint before this migration.
      if (!actualChecks.includes(check) && !actualChecks.includes(expected.checks.find(x => x.startsWith(field ?? check)) ?? check)) refuse(`constraint in ${table}: ${field ?? "lease"}`);
    }
    if (introduced >= STRICT_TABLES_FROM && JSON.stringify(explicitIndexes(database, table)) !== JSON.stringify(expected.indexes)) refuse(`indexes of ${table}`);
    // Indexes of a table from EXACT_FROM on match their reference text exactly too.
    if (introduced >= EXACT_FROM && JSON.stringify(exactIndexes(database, table)) !== JSON.stringify(expected.exactIndexes)) refuse(`indexes of ${table}`);
    const keys = uniqueKeys(database, table);
    if (expected.uniqueKeys.some(key => !keys.includes(key))) refuse();
    const foreignKeys = database.prepare(`PRAGMA foreign_key_list("${table}")`).all() as ForeignKey[];
    for (const key of expected.foreignKeys) {
      if (!columns.some(x => x.name === key.from)) continue;
      if (!foreignKeys.some(x => x.table === key.table && x.from === key.from && x.to === key.to && x.on_delete === key.on_delete && x.on_update === key.on_update)) refuse();
    }
    // Migration 24 removed the old legacy_id foreign key.
    if (foreignKeys.some(key => !expected.foreignKeys.some(x => x.from === key.from && x.table === key.table) && !(table === "knowledge_import_sources" && key.from === "legacy_id" && version < 24))) refuse();
  }
  const auditIndex = database.prepare("SELECT sql FROM sqlite_master WHERE name='claim_audit_history'").pluck().get();
  if (auditIndex !== (version >= 61 ? claimAuditIndex : undefined)) refuse("claim audit index");
  // The request list names these with INDEXED BY, so without one it fails. They are on
  // tables older than the step, whose indexes are not compared above.
  const namedIndex = database.prepare("SELECT sql FROM sqlite_master WHERE name=?").pluck();
  for (const [name, columns] of Object.entries(REMOTE_HISTORY_INDEXES)) {
    if (namedIndex.get(name) !== (version >= REMOTE_REGISTRATION_VERSION ? `CREATE INDEX ${name} ON ${columns}` : undefined)) refuse(`remote history index ${name}`);
  }
  const ownershipIndex = database.prepare("SELECT sql FROM sqlite_master WHERE type='index' AND name='one_active_reservation_per_project'").get() as {sql:string}|undefined;
  if (!ownershipIndex || !/createuniqueindex(?:ifnotexists)?one_active_reservation_per_projectonreservations\(project_id\)wherereleased_atisnull/i.test(ownershipIndex.sql.replace(/\s+/g,""))) refuse();
  const actualTriggers = database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all() as Array<{name:string;sql:string}>;
  // The expected set is a function of the version: schema-49 coverage, then each later step's
  // fence coverage and its other triggers (see security-coverage.ts); nothing else is accepted.
  // Schema-49 triggers keep the released normalised comparison; later steps' compare exactly.
  const expectedTriggers = new Map(schemaTriggersAt(version)
    .map(trigger => [trigger.name, { sql: trigger.step >= EXACT_FROM ? trigger.sql : normalizedSql(trigger.sql), exact: trigger.step >= EXACT_FROM }] as const));
  if (actualTriggers.length !== expectedTriggers.size || actualTriggers.some(actual => {
    const expected = expectedTriggers.get(actual.name);
    return !expected || expected.sql !== (expected.exact ? actual.sql : normalizedSql(actual.sql));
  })) refuse("security triggers");
  return { version, fresh: false };
}

export function snapshotAttachments(database: Database.Database, limit = 50_000): Array<{ sha256: string; size: number }> {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='knowledge_attachments'").get()) return [];
  const rows = database.prepare("SELECT DISTINCT sha256, size FROM knowledge_attachments ORDER BY sha256 LIMIT ?").all(limit + 1) as Array<{ sha256: string; size: number }>;
  if (rows.length > limit) throw new Error("Backup exceeds attachment metadata limit.");
  return rows;
}
