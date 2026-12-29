import type { AppPaths } from "../paths";
import { applySqliteUpgrade, inspectSqliteProjectIds, inspectSqliteUpgrade, type ProjectIdInspection, type UpgradeApplyResult, type UpgradeInspection } from "../infrastructure/sqlite";
import { controllerMaintenanceBackup, type MaintenanceBackupOptions } from "./maintenance-backup";
export type { ProjectIdInspection, UpgradeApplyResult, UpgradeInspection } from "../infrastructure/sqlite";
export type { MaintenanceBackupOptions } from "./maintenance-backup";

/*
 * The composition of the explicit offline upgrade and of its project ID
 * diagnostic. Only the command runner `src/cli/upgrade.ts` imports this file,
 * and only the CLI entry imports the runner (`schema-entry-points.test.ts`
 * guards this). `target` exists for tests at an explicit lower target;
 * omitted, it is the supported schema.
 */

/** `upgrade inspect`: reads the state and, only when an upgrade is needed and every project ID is valid, writes the plan. */
export function inspectUpgrade(paths: AppPaths, decisions?: unknown, target?: number): UpgradeInspection {
  return inspectSqliteUpgrade(paths, target, decisions);
}

/**
 * `project-ids inspect`: one page of the Knowledge project IDs outside the
 * contract grammar, under the upgrade's locks and inspection-only ownership.
 * It reads and writes no plan. A continuation names its offset and the
 * preflight of the first page.
 */
export function inspectUpgradeProjectIds(paths: AppPaths, request: { offset?: number; expect?: string }, target?: number): ProjectIdInspection {
  return inspectSqliteProjectIds(paths, request, target);
}

/**
 * `upgrade apply --expect <plan hash>`: executes exactly that plan after a
 * pre-upgrade backup written by `createControllerBackup` into
 * `<backup.directory>/pre-upgrade-v<source schema>-<UUID>`.
 */
export function applyUpgrade(paths: AppPaths, command: { expect: string }, backup: MaintenanceBackupOptions, target?: number): Promise<UpgradeApplyResult> {
  return applySqliteUpgrade(paths, command, controllerMaintenanceBackup(paths, "pre-upgrade", backup, target), target);
}
