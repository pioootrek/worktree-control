import type Database from "better-sqlite3";
import { SECURITY_FENCE_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSION } from "./migration-registry";

/**
 * Where a database names a Knowledge project by its ID, for the offline repair
 * of IDs outside the contract grammar (`project-id-repair-links.ts`).
 *
 * Every column of every table has an entry at both schemas the repair accepts:
 * the released 49 and the supported version. A database with another table or
 * column is refused, so a later step cannot add a reference the repair would
 * miss. A column at step `n` or later is written `name@n`.
 */

/**
 * What the repair does with a column:
 * - `project`: the value is a project ID; it is rewritten.
 * - `history`: the JSON snapshot of the state before a change; only its own project ID is rewritten.
 * - `reserved`: IDs of a namespace a project may not share, now or in the
 *   mapping journal. A new ID may not occur there; an old one means something else.
 * - `refused`: the value is a project ID that only the new authorization
 *   writes, and it accepts no ID outside the grammar. An old ID there stops the repair.
 * - `refused_json`: the same for JSON; an old ID as any key or string stops it, and a new one where the JSON names a project.
 * - `live_json`: JSON of a current record whose format has no project ID. An old or new one under a project key stops the repair.
 * - `counted`: history that keeps the old ID; the report counts its rows. A new ID there stops nothing: history gives no project anything.
 */
export type ProjectIdDisposition = "project" | "history" | "reserved" | "refused" | "refused_json" | "live_json" | "counted";

/** Every table with every column. A table or column the oldest accepted schema lacks names the step that adds it. */
export const PROJECT_ID_REPAIR_COLUMNS: Readonly<Record<string, string>> = Object.freeze({
  schema_migrations: "version applied_at name checksum",
  projects: "id name repository_path port launch_preset tls_mode tls_key_path tls_cert_path tls_ca_path executable args_json environment_json environment_profiles_json"
    + " selected_environment_profile test_environment_profiles_json test_preset_profiles_json test_preset_timeouts_json healthcheck_path startup_timeout_ms"
    + " selected_worktree_path created_at updated_at configuration_revision godot_web_json parent_project_id@51 incarnation@51 mapping_version@51",
  reservations: "id project_id worktree_path kind owner reason created_at expires_at maximum_expires_at token_hash idempotency_key released_at released_by"
    + " principal_id credential_id request_fingerprint provider_bound",
  audit_events: "id project_id event_type actor details_json created_at",
  controller_settings: "key value_json updated_at",
  controller_audit_events: "id event_type actor details_json created_at",
  worktree_storage_samples: "id project_id worktree_path total_bytes next_bytes next_cache_bytes node_modules_bytes top_directories_json measured_at",
  test_runs: "id project_id worktree_path worktree_head worktree_branch worktree_dirty preset_id preset_name adapter actor phase queue_position executable args_json cwd"
    + " queued_at started_at finished_at exit_code signal error logs_json idempotency_key environment_mode environment_profile inherited_server_profile"
    + " environment_variable_names_json source_json telemetry_json provider_bound",
  test_run_summaries: "run_id project_id queued_at terminal bytes summary_json",
  test_summary_coverage: "project_id records bytes evicted last_pruned_at",
  test_run_requesters: "run_id principal_id credential_id project_id session_owner reservation_id lease_token_hash",
  test_run_origins: "run_id@62 credential_id@62 credential_generation@62 intent_key@62 origin_json@62",
  human_test_run_requesters: "run_id project_id principal_id session_owner authority_json reference_json reservation_id fingerprint",
  human_test_run_intents: "principal_id idempotency_key session_key run_id fingerprint retain_until",
  human_runtime_leases: "reservation_id principal_id session_key evidence_key generation membership_revision permissions_json fingerprint expires_at maximum_expires_at session_deadline",
  human_runtime_intents: "session_key idempotency_key principal_id project_id membership_revision fingerprint reservation_id state result_json retain_until"
    + " configuration_bound configuration_context_json",
  runtime_delegations: "principal_id project_id sponsor_id actions_json revision expires_at updated_at revoked_at",
  runtime_credential_scopes: "credential_id project_id actions_json created_at",
  runtime_human_memberships: "principal_id project_id scope_kind role permissions_json revision updated_at revoked_at",
  dev_environment_vaults: "project_id version ciphertext",
  remote_principals: "id kind status",
  remote_project_identities: "id name source_remote status parent_project_id@51 incarnation@51 mapping_version@51",
  remote_workers: "id principal_id name status last_contact_at account_id@63 generation@63 registered_at@63 registered_by@63",
  remote_principal_project_grants: "principal_id project_id permissions_json revoked_at",
  remote_worker_project_grants: "worker_id project_id local_project_id preset_ids_json revoked_at",
  remote_worker_projects: "worker_id@63 project_id@63 preset_ids_json@63",
  remote_verification_requests: "id project_id worker_id requested_by commit_sha preset_id idempotency_key phase created_at updated_at identity_project_id@63",
  remote_verification_attempts: "id request_id worker_id sequence phase version local_run_id executed_commit_sha failure_kind error_code accepted_at last_reported_at finished_at"
    + " worker_generation@63",
  remote_verification_cancellations: "request_id requested_at",
  remote_verification_reports: "attempt_id sequence payload_json",
  remote_worker_receipts: "attempt_id payload_json",
  principal_credentials: "id principal_id kind label token_prefix verifier_hash status expires_at created_at revoked_at last_used_at",
  knowledge_projects: "id name status revision created_at updated_at",
  knowledge_project_grants: "principal_id project_id permissions_json revoked_at",
  knowledge_project_runtime_links: "knowledge_project_id runtime_project_id linked_at unlinked_at",
  knowledge_role_bindings: "principal_id project_id role revision updated_at revoked_at",
  knowledge_threads: "id project_id title body revision created_by created_at updated_at",
  knowledge_replies: "id project_id thread_id body revision created_by created_at updated_at",
  knowledge_tasks: "id project_id title description status priority revision created_by created_at updated_at current_state_json",
  knowledge_relations: "id project_id type source_kind source_id target_kind target_id revision created_by created_at",
  knowledge_history: "id project_id record_kind record_id operation previous_json principal_id authentication_method revision created_at",
  knowledge_idempotency: "principal_id project_id operation idempotency_key request_hash result_json created_at",
  knowledge_memories: "id project_id title body category tags_json legacy_id sources_json status superseded_by_json approval_json revision created_by created_at updated_at",
  knowledge_attachments: "id project_id record_kind record_id filename media_type size sha256 created_by created_at",
  knowledge_import_batches: "id plan_id plan_hash source_id source_repository source_commit target_project_id target_project_name expected_target_revision actor_principal_id"
    + " status cursor total_items created_at updated_at published_at error authentication_method",
  knowledge_import_staging: "batch_id ordinal mapping_json",
  knowledge_import_sources: "id project_id batch_id source_id source_repository source_commit source_path legacy_id source_sha256 mapping_version target_kind target_id"
    + " original_payload_json created_at target_revision",
  knowledge_import_origins: "project_id@64 source_id@64 derivation_project_id@64",
  authentication_ba_user: "id name email emailVerified image createdAt updatedAt twoFactorEnabled",
  authentication_ba_session: "id expiresAt token createdAt updatedAt ipAddress userAgent userId",
  authentication_ba_account: "id accountId providerId userId accessToken refreshToken idToken accessTokenExpiresAt refreshTokenExpiresAt scope password createdAt updatedAt",
  authentication_ba_verification: "id identifier value expiresAt createdAt updatedAt",
  authentication_ba_two_factor: "id secret backupCodes userId verified failedVerificationCount lockedUntil",
  authentication_ba_passkey: "id name publicKey userId credentialID counter deviceType backedUp transports createdAt aaguid",
  authentication_provider_subjects: "provider_id subject principal_id status linked_at revoked_at",
  authentication_account_policies: "provider_id subject generation policy_revision totp_selected passkey_selected updated_at",
  authentication_totp_steps: "provider_id subject last_step",
  authentication_passkey_trust: "credential_id native_id provider_id subject handle fingerprint verified_uv trusted_at",
  authentication_passkey_staged: "credential_id native_id capability provider_id subject handle fingerprint generation policy_revision session_id original_deadline deadline",
  authentication_factor_contexts: "capability provider_id purpose subject principal_id session_id native_id handle credential binding generation policy_revision authenticated_at"
    + " original_deadline deadline used",
  authentication_factor_budgets: "provider_id scope subject epoch charged",
  authentication_factor_receipts: "attempt_id provider_id capability purpose subject principal_id credential binding generation policy_revision epoch deadline state session_id",
  authentication_session_evidence: "session_id provider_id subject method authenticated_at original_deadline generation policy_revision credential credential_binding attempt_id",
  authentication_session_issuance: "session_id state original_deadline",
  security_checkpoint: "singleton installation epoch",
  upgrade_marker: "singleton@50 state@50 changed_at@50 plan_hash@50",
  project_mapping_clock: "singleton@51 value@51",
  project_mapping_journal: "sequence@51 subject_kind@51 subject_id@51 subject_incarnation@51 project_id@51 basis@51 plan_hash@51 run_receipt@51 recorded_at@51",
  account_grants: "account_id@52 role@52 scope_kind@52 project_id@52 granted_at@52",
  operation_idempotency: "operation_id@53 principal@53 idempotency_key@53 attempt@53 key_id@53 fingerprint@53 state@53 resources_json@53 result_json@53 transitions_json@53"
    + " charged_bytes@53 created_at@53 updated_at@53 expires_at@53",
  owner_continuity: "singleton@57 format@57 origin@57 owners@57 identity@57 plan_hash@57 recorded_at@57",
  owner_continuity_members: "principal_id@57 source_status@57",
  role_revisions: "scope_kind@58 subject_id@58 revision@58",
  coordination_sessions: "id@59 generation@59 verifier@59 installation_id@59 mode@59 policy_generation@59 listener@59 actor_kind@59 account_id@59 path@59 credential_id@59"
    + " credential_generation@59 created_at@59 first_used_at@59 last_activity_at@59 expires_at@59 closed_at@59 retain_until@59",
  registration_claim_floor: "singleton@60 revision@60 removing@60",
  registration_claim_slots: "registration_id@60 revision@60 changed_at@60 claim_id@60 worktree_path@60 reason@60 acquired_at@60 renewed_at@60 expires_at@60 holder_session_id@60"
    + " holder_session_generation@60 holder_path@60 holder_credential_id@60 holder_credential_generation@60 holder_installation_id@60 holder_mode@60 holder_policy_generation@60",
  registration_claim_observations: "registration_id@61 observed_at@61",
});

export interface ProjectIdPosition {
  readonly table: string;
  readonly column: string;
  readonly disposition: ProjectIdDisposition;
  /** The first schema at which the column has this meaning; the released one when absent. */
  readonly since?: number;
  /** The rows in which it has this meaning; every row when absent. Fixed SQL. */
  readonly where?: string;
}

/**
 * The columns that hold or may name a Knowledge project ID, in the order the
 * repair rewrites and reports them. Every other column of
 * {@link PROJECT_ID_REPAIR_COLUMNS} was read and is left alone:
 *
 * - `project_id` of a registration's tables (`reservations`, `test_runs`,
 *   `runtime_*`, `human_*`, `audit_events`, the vault, summaries, samples) is
 *   `projects.id`, and that of `remote_*` tables is an identity of
 *   `remote_project_identities`, except where a step changed it (below).
 * - IDs of imported records, `knowledge_import_batches.id` and
 *   `knowledge_idempotency.request_hash` were derived from the old ID and stay.
 *   `knowledge_import_origins` lets the readers verify them.
 * - `knowledge_import_staging.mapping_json` and
 *   `knowledge_import_sources.original_payload_json` hold a source's own content.
 * - `remote_worker_receipts` and `remote_verification_reports` hold what a
 *   worker told a controller; a receipt names the project of that controller.
 * - Titles, bodies, names, tags, paths, labels and error texts are text, not references.
 */
export const PROJECT_ID_REPAIR_POSITIONS: readonly ProjectIdPosition[] = Object.freeze(([
  ["knowledge_project_grants", "project_id", "project"],
  ["knowledge_role_bindings", "project_id", "project"],
  ["knowledge_project_runtime_links", "knowledge_project_id", "project"],
  ["knowledge_threads", "project_id", "project"],
  ["knowledge_replies", "project_id", "project"],
  ["knowledge_tasks", "project_id", "project"],
  ["knowledge_relations", "project_id", "project"],
  ["knowledge_memories", "project_id", "project"],
  ["knowledge_attachments", "project_id", "project"],
  ["knowledge_history", "project_id", "project"],
  ["knowledge_history", "record_id", "project", undefined, "record_kind='project'"],
  ["knowledge_history", "previous_json", "history"],
  ["knowledge_idempotency", "project_id", "project"],
  // No foreign key, and a batch of any status can name a project that was never created.
  ["knowledge_import_batches", "target_project_id", "project"],
  ["knowledge_import_sources", "project_id", "project"],
  ["projects", "id", "reserved"],
  ["remote_project_identities", "id", "reserved"],
  ["project_mapping_journal", "subject_id", "reserved", 51],
  ["projects", "parent_project_id", "refused", 51],
  ["remote_project_identities", "parent_project_id", "refused", 51],
  ["project_mapping_journal", "project_id", "refused", 51],
  ["account_grants", "project_id", "refused", 52],
  // An installation-wide role set names an account, which may be called like a project.
  ["role_revisions", "subject_id", "refused", 58, "scope_kind='project'"],
  // Until step 63 this column named a remote identity.
  ["remote_verification_requests", "project_id", "refused", 63],
  ["remote_worker_projects", "project_id", "refused", 63],
  // Rows exist only for projects repaired before. The former IDs in them are history that no second project may claim.
  ["knowledge_import_origins", "project_id", "refused", 64],
  ["knowledge_import_origins", "derivation_project_id", "refused", 64],
  ["operation_idempotency", "resources_json", "refused_json", 53],
  ["operation_idempotency", "result_json", "refused_json", 53],
  ["operation_idempotency", "transitions_json", "refused_json", 53],
  ["test_run_origins", "origin_json", "refused_json", 62],
  ["knowledge_tasks", "current_state_json", "live_json"],
  ["knowledge_memories", "sources_json", "live_json"],
  ["knowledge_memories", "superseded_by_json", "live_json"],
  ["knowledge_memories", "approval_json", "live_json"],
  ["controller_audit_events", "details_json", "counted"],
  ["audit_events", "details_json", "counted"],
  ["knowledge_idempotency", "result_json", "counted"],
] as ReadonlyArray<readonly [string, string, ProjectIdDisposition, number?, string?]>)
  .map(([table, column, disposition, since, where]) => Object.freeze({ table, column, disposition, ...(since === undefined ? {} : { since }), ...(where === undefined ? {} : { where }) })));

/** The schemas the repair reads and writes: the released one and the one a pending installation has. */
export const PROJECT_ID_REPAIR_SCHEMAS: readonly number[] = Object.freeze([SECURITY_FENCE_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSION]);

export const positionName = (position: ProjectIdPosition): string => `${position.table}.${position.column}`;
/** The positions that exist with their meaning at `schema`. */
export const projectIdPositions = (schema: number): readonly ProjectIdPosition[] => PROJECT_ID_REPAIR_POSITIONS.filter(position => (position.since ?? 0) <= schema);

/** `table.column` of every classified column at `schema`. */
export function classifiedColumns(schema: number): Set<string> {
  return new Set(Object.entries(PROJECT_ID_REPAIR_COLUMNS).flatMap(([table, columns]) => columns.split(" ").flatMap(entry => {
    const [column, since] = entry.split("@");
    return since === undefined || Number(since) <= schema ? [`${table}.${column}`] : [];
  })));
}

/**
 * How a database's tables and columns differ from the inventory at `schema`,
 * sorted; both lists are empty for a schema the repair knows. Read-only.
 * `unknown` holds stored names, which a caller must not print unescaped.
 */
export function inventoryDifference(database: Database.Database, schema: number): { unknown: string[]; missing: string[] } {
  const classified = classifiedColumns(schema), stored = new Set<string>();
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name NOT LIKE 'sqlite~_%' ESCAPE '~' ORDER BY name").pluck().all() as string[];
  for (const table of tables) {
    // `table_xinfo` also lists generated and hidden columns, which `table_info` leaves out.
    for (const { name } of database.prepare(`PRAGMA table_xinfo("${table.replaceAll("\"", "\"\"")}")`).all() as Array<{ name: string }>) stored.add(`${table}.${name}`);
  }
  return { unknown: [...stored].filter(column => !classified.has(column)).sort(), missing: [...classified].filter(column => !stored.has(column)).sort() };
}
