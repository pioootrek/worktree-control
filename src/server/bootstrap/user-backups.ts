import type { AuthenticationMode } from "@/shared/contracts/authentication";
import type { ProjectId } from "@/shared/contracts/operations";
import type { UserExportResultDto, UserScheduleSuspension } from "@/shared/contracts/user-backup-results";
import { databaseAdmissionFailure } from "../database-admission";
import { UserBackupError, type StoredExecution, type UserBackupErrorCode, type UserScheduleDependencies, type UserSchedules } from "../modules/backups";
import {
  allOf, authenticated, decideForPrincipal, onProject, OperationError, resolveAll, sqliteGrants, SqliteResourceResolver, type OperationRequirement, type StoredPrincipal, type UserBackupOperationPorts,
} from "../modules/operations";
import type { SqliteStateStore } from "../sqlite-store";

const EXPORT_PROJECT: OperationRequirement = Object.freeze({ require: allOf(onProject("knowledge:export", "project"), onProject("attachments:read", "project")) });

/**
 * What a schedule's stored owner may do now, decided on the current grants of
 * the phase it is called in. No credential, session or grant is kept with a
 * schedule, and a refusal never falls back to installation authority.
 */
export function scheduleOwnerRefusal(store: Pick<SqliteStateStore, "projectDirectoryReader" | "accountGrantsReader">, mode: () => string): UserScheduleDependencies["refusal"] {
  return (owner, projectId): UserScheduleSuspension | null => {
    const reader = store.projectDirectoryReader();
    if (reader.project(projectId as ProjectId)?.status !== "active") return "project_unavailable";
    const grants = sqliteGrants(store.accountGrantsReader())(), principal = owner as StoredPrincipal;
    const authority = { principal, grants, now: Date.now(), mode: mode() as AuthenticationMode, listener: "api" as const };
    // A principal the mode does not admit, or an unknown or disabled account, holds nothing at all.
    if (!decideForPrincipal({ ...authority, requirement: { require: authenticated() }, resources: {} }).allowed) return "owner_unavailable";
    const resources = resolveAll(new SqliteResourceResolver(reader), { project: { kind: "project", id: projectId } });
    return decideForPrincipal({ ...authority, requirement: EXPORT_PROJECT, resources }).allowed ? null : "permission_lost";
  };
}

const FAILURE = {
  missing: ["not_found", "user_export_not_found"], owner: ["conflict", "schedule_owner_not_permitted"], policy: ["conflict", "user_backup_policy"],
  limit: ["conflict", "user_backup_limit"], changed: ["conflict", "user_backup_changed"], busy: ["busy", "user_backups_busy"], failed: ["unavailable", "user_backups_failed"],
} as const satisfies Record<UserBackupErrorCode, readonly [string, string]>;

/** Only fixed codes leave the exports: a file failure names a host path. */
function answered<T>(action: () => T): T {
  try { return action(); } catch (error) {
    if (error instanceof UserBackupError) throw new OperationError(...FAILURE[error.code]);
    if (error instanceof OperationError || databaseAdmissionFailure(error)) throw error;
    throw new OperationError("unavailable", "user_backups_failed");
  }
}

export function userBackupPorts(store: Pick<SqliteStateStore, "projectCatalogReader">, schedules: UserSchedules): UserBackupOperationPorts {
  const result = (execution: StoredExecution): UserExportResultDto => ({
    executionId: execution.executionId, scheduleId: execution.configuration.id, projectId: execution.configuration.projectId, version: execution.configuration.version,
    dueAt: new Date(execution.dueAt).toISOString(), finishedAt: execution.finishedAt, state: execution.state, reason: execution.reason, available: schedules.available(execution),
  });
  const owner = (value: { owner: StoredExecution["configuration"]["owner"] }) => value.owner as StoredPrincipal;
  return {
    resolveSchedule(id) {
      const schedule = schedules.schedule(id);
      return schedule && { projectId: schedule.projectId, owner: owner(schedule), version: schedule.version };
    },
    resolveExecution(id) {
      const execution = schedules.execution(id);
      return execution && { projectId: execution.configuration.projectId, owner: owner(execution.configuration) };
    },
    overview: caller => answered(() => {
      const { projects, targets, scopes, ...policy } = schedules.policy;
      void scopes;
      const catalog = store.projectCatalogReader();
      const last = new Map<string, StoredExecution>();
      for (const execution of schedules.executions()) if (!last.has(execution.configuration.id)) last.set(execution.configuration.id, execution);
      return {
        policy, targets: targets.map(target => target.id), busy: schedules.busy, remainingSchedules: schedules.remaining(caller),
        projects: projects.flatMap(id => {
          const project = catalog.project(id);
          return project?.status === "active" ? [{ projectId: project.id, name: project.name }] : [];
        }),
        schedules: schedules.schedules().map(schedule => {
          const { id, restoreGeneration, nextAt, reason, ...settings } = schedule, latest = last.get(id);
          void restoreGeneration; void reason;
          return { ...settings, scheduleId: id, nextAt: nextAt === null ? null : new Date(nextAt).toISOString(), reason: schedules.attention(schedule), lastResult: latest ? result(latest) : null };
        }),
      };
    }),
    results: () => answered(() => schedules.executions().map(execution => ({ owner: owner(execution.configuration), result: result(execution) }))),
    artifact: executionId => answered(() => {
      const execution = schedules.execution(executionId);
      if (!execution) throw new UserBackupError("missing");
      const { scheduleId, projectId, scope, version, dueAt, data } = schedules.artifact(execution);
      return { executionId, scheduleId, projectId, scope, version, dueAt, data } as ReturnType<UserBackupOperationPorts["artifact"]>;
    }),
    save: ({ scheduleId, expectedVersion, ...settings }, by, commit) => answered(() => {
      const saved = schedules.saveSchedule(settings, scheduleId === undefined ? { owner: by } : { id: scheduleId, expectedVersion: expectedVersion! }, commit);
      return { scheduleId: saved.id, projectId: saved.projectId, version: saved.version, owner: owner(saved) };
    }),
    recoverable: () => answered(() => schedules.recovery.list()),
    recoveryPreview: executionId => answered(() => schedules.recovery.preview(executionId)),
    recoveryCleanup: ({ executionId, confirmation }, commit) => answered(() => {
      schedules.assertRecovery();
      return schedules.recovery.cleanup(executionId, confirmation, commit);
    }),
  };
}
