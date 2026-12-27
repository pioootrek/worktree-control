/**
 * The reasons a worker names for a test that did not run, and the end of one that ran and failed. An error code of a
 * report stays a free identifier: a broker stores and answers a code it does not know, and an older worker sends codes
 * that are not listed here. Only these have a sentence; any other is shown as it came.
 */
export const REMOTE_FAILURE_GROUPS = {
  /** Paths, tools and records of the worker's own machine. The worker checks these when it starts. */
  machine: [
    "worker_clone_missing", "worker_clone_unsafe", "independent_source_cache_required",
    "worker_workspace_unsafe", "workspace_root_invalid", "worker_paths_overlap", "worker_data_unsafe", "worker_token_unsafe",
    "worker_project_unknown", "worker_project_missing",
    "worker_toolchain_unavailable", "worker_node_unavailable", "worker_node_mismatch", "worker_pnpm_unavailable", "worker_pnpm_mismatch",
    "worker_platform_unsupported", "worker_identity_unavailable", "worker_recovery_blocked", "worker_disk_full",
  ],
  source: ["source_command_failed", "source_unavailable", "commit_unavailable", "workspace_invalid", "source_mismatch", "source_observation_failed"],
  project: [
    "local_mapping_forbidden", "preset_unavailable", "preset_changed", "remote_preset_not_supported", "secret_free_profile_required",
    "project_manifest_invalid", "project_reserved", "source_cache_busy",
  ],
  dependencies: [
    "dependency_setup_disabled", "dependency_lockfile_required", "dependency_lockfile_outdated", "lockfile_version_unsupported",
    "package_manager_mismatch", "dependency_registry_unreachable", "dependency_registry_refused", "dependency_package_not_found",
    "dependency_engine_unsupported", "dependency_script_failed", "dependency_integrity_failed", "dependency_policy_refused",
    "dependency_install_failed", "dependency_policy_invalid", "repository_runtime_install_forbidden", "repository_credentials_forbidden",
    "dependency_config_plugins_unsupported", "fresh_dependencies_required", "dependency_metadata_invalid", "dependency_metadata_changed",
  ],
  run: ["preparation_timeout", "preparation_failed", "admission_failed", "run_not_started", "run_stopped_on_worker", "test_failed"],
} as const;

export type RemoteFailureGroup = keyof typeof REMOTE_FAILURE_GROUPS;
export type RemoteFailureCode = (typeof REMOTE_FAILURE_GROUPS)[RemoteFailureGroup][number];

const codes: ReadonlySet<string> = new Set(Object.values(REMOTE_FAILURE_GROUPS).flat());
export function isRemoteFailureCode(value: unknown): value is RemoteFailureCode {
  return typeof value === "string" && codes.has(value);
}
