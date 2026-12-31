import type { AppPaths } from "../paths";
import {
  applySqliteProjectIdRepair, applySqliteUpgrade, inspectSqliteProjectIdImports, inspectSqliteProjectIdRepair, inspectSqliteProjectIds, inspectSqliteUpgrade, UpgradeError,
  type ProjectIdImportsInspection, type ProjectIdInspection, type ProjectIdRepairInspection, type ProjectIdRepairResult, type ProjectIdRepairSchedules, type UpgradeApplyResult, type UpgradeInspection,
} from "../infrastructure/sqlite";
import { inspectProjectIdRepairSchedules, ProjectIdScheduleError } from "../modules/backups";
import { controllerMaintenanceBackup, type MaintenanceBackupOptions } from "./maintenance-backup";
export type { ProjectIdImportsInspection, ProjectIdInspection, ProjectIdRepairInspection, ProjectIdRepairResult, UpgradeApplyResult, UpgradeInspection } from "../infrastructure/sqlite";
export type { MaintenanceBackupOptions } from "./maintenance-backup";

/*
 * The composition of the explicit offline upgrade, of its project ID
 * diagnostic and of the project ID repair. Only the command runner `src/cli/upgrade.ts` imports this file,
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

/** The export schedule files beside the database, read by the module that owns them. Only its fixed codes, file name and position pass into the refusal. */
const repairSchedules: ProjectIdRepairSchedules = request => {
  try { return inspectProjectIdRepairSchedules(request); } catch (error) {
    if (!(error instanceof ProjectIdScheduleError)) throw error;
    const at = error.mapping === null ? "" : ` for mapping ${error.mapping}, counted from 0 in byte order of the old IDs`;
    throw new UpgradeError("project_ids_schedule_refused", "project-ids inspect", false, undefined,
      { findings: [{ table: "export schedules", id: error.code, problem: `${error.file ?? "the schedule files"} refused${at}` }], count: 1, truncated: false });
  }
};

/**
 * `project-ids inspect --mapping`: checks the operator's mapping file (an
 * absolute path) against the database and the export schedule files, and
 * writes the private repair plan that {@link applyProjectIdRepair} names.
 */
export function inspectProjectIdRepair(paths: AppPaths, request: { mappingFile: string }, target?: number): ProjectIdRepairInspection {
  return inspectSqliteProjectIdRepair(paths, request, repairSchedules, target);
}

/**
 * `project-ids apply --expect <plan hash>`: executes exactly that plan after a
 * backup written by `createControllerBackup` into
 * `<backup.directory>/pre-project-id-repair-v<schema>-<UUID>`, or confirms
 * from the stored evidence, without a write or a backup, that it was executed.
 */
export function applyProjectIdRepair(paths: AppPaths, command: { expect: string }, backup: MaintenanceBackupOptions, target?: number): Promise<ProjectIdRepairResult> {
  return applySqliteProjectIdRepair(paths, command, controllerMaintenanceBackup(paths, "pre-project-id-repair", backup, target), repairSchedules, target);
}

/** `project-ids imports`: one page of the recorded results of completed Hub imports. Read-only; it runs no import. */
export function inspectProjectIdImports(paths: AppPaths, request: { offset?: number; expect?: string }, target?: number): ProjectIdImportsInspection {
  return inspectSqliteProjectIdImports(paths, request, target);
}
