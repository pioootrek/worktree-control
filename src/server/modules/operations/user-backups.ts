import type { ProjectId } from "@/shared/contracts/operations";
import {
  parseUserBackupInput, USER_BACKUP_INVALID_INPUT, type UserBackupInput, type UserBackupOperationId,
} from "@/shared/contracts/user-backup-operations";
import { decodeUserBackupResult, type UserBackupResult } from "@/shared/contracts/user-backup-results";
import { durablePrincipal } from "./decide";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, MutationOperation, PhaseScope, ReadOperation } from "./operation";
import type { ReleaseContext } from "./release";
import { allOf, collection, installation, onProject, scheduleOwner, type OperationRequirement, type ResourceRef, type StoredPrincipal } from "./requirements";
import { sameRelation } from "./resolver";
import { scheduleExecutionRef, scheduleRef, vacantScheduleRef } from "./schedule-address";
import { synchronous } from "./synchronous";
import type { UserBackupOperationPorts } from "./user-backup-ports";

type Result<N extends UserBackupOperationId> = UserBackupResult<N>;
type Read<N extends UserBackupOperationId> = ReadOperation<UserBackupInput<N>, Result<N>, Result<N>>;
type Mutation<N extends UserBackupOperationId> = MutationOperation<UserBackupInput<N>, Result<N>, Result<N>>;

export interface UserBackupOperations {
  readonly "user_backup.overview": ReadOperation<UserBackupInput<"user_backup.overview">, OverviewRows, Result<"user_backup.overview">>;
  readonly "user_backup.save": Mutation<"user_backup.save">;
  readonly "user_backup.status": ReadOperation<UserBackupInput<"user_backup.status">, StatusRows, Result<"user_backup.status">>;
  readonly "user_backup.artifact": Read<"user_backup.artifact">;
  readonly "user_export.recovery_list": Read<"user_export.recovery_list">;
  readonly "user_export.recovery_preview": Read<"user_export.recovery_preview">;
  readonly "user_export.recovery_cleanup": Mutation<"user_export.recovery_cleanup">;
}
type OverviewRows = ReturnType<UserBackupOperationPorts["overview"]> & { caller: StoredPrincipal };
type StatusRows = { input: UserBackupInput<"user_backup.status">; rows: ReturnType<UserBackupOperationPorts["results"]> };

const excludedListeners = Object.freeze(["worker", "offline"] as const);
const EXPORT = "knowledge:export", ATTACHMENTS = "attachments:read";
/** Release of an item needs both permissions on its project (`ReleaseContext.filter`). */
const OWN_ITEMS: OperationRequirement = { require: allOf(collection(EXPORT), collection(ATTACHMENTS)) };
const RECOVERY: OperationRequirement = { require: installation("backups:manage") };
const none = (): Record<string, ResourceRef> => ({});
const invalidResult = () => new OperationError("internal", "invalid_user_backup_result");
const unavailable = (): never => { throw new OperationError("unavailable", "user_backups_unavailable"); };

function parse<N extends UserBackupOperationId>(id: N) {
  return (raw: unknown): UserBackupInput<N> => {
    try { return parseUserBackupInput(id, raw); } catch { throw new OperationError("invalid_request", USER_BACKUP_INVALID_INPUT); }
  };
}

/** Decoded on every release, replays included. An adapter's result never reaches an error. */
function checked<N extends UserBackupOperationId>(id: N, raw: unknown): Result<N> {
  const value = synchronous(raw, "user_backups_not_synchronous");
  try { return decodeUserBackupResult(id, value); } catch { throw invalidResult(); }
}

/** The page after `cursor`, which names an item the caller has already been given. */
function pageAfter<T>(items: readonly T[], idOf: (item: T) => string, { limit, cursor }: { limit: number; cursor?: string }): { items: T[]; nextCursor: string | null } {
  const start = cursor === undefined ? 0 : items.findIndex(item => idOf(item) === cursor) + 1;
  if (cursor !== undefined && start === 0) throw new OperationError("invalid_request", "invalid_cursor");
  const page = items.slice(start, start + limit);
  return { items: page, nextCursor: items.length > start + limit ? idOf(page.at(-1)!) : null };
}

/** An account's own items on projects where it holds both permissions; full authority sees all. Before any paging. */
function mine<T>(release: ReleaseContext, items: readonly T[], projectOf: (item: T) => string, ownerOf: (item: T) => StoredPrincipal): T[] {
  return release.filter(items, item => projectOf(item) as ProjectId, EXPORT).filter(item => release.owns(ownerOf(item)));
}

/**
 * D3-10, dispositions 3.10 and 4.4: export schedules with a durable owner. An
 * account sees and changes only its own; a schedule of another owner answers
 * like a missing one. The recovery operations administer the files of every
 * owner and release no owner, project or path.
 */
export function createUserBackupOperations(configured: UserBackupOperationPorts | undefined): UserBackupOperations {
  const ports = () => configured ?? unavailable();

  const overview: UserBackupOperations["user_backup.overview"] = {
    id: "user_backup.overview", kind: "read", excludedListeners, parse: parse("user_backup.overview"), resources: none, requirement: OWN_ITEMS,
    publicKeys: ["policy", "projects", "targets", "schedules", "remainingSchedules", "busy"],
    read(_input, scope: PhaseScope) {
      const caller = durablePrincipal(scope.authority);
      return { ...synchronous(ports().overview(caller), "user_backups_not_synchronous"), caller };
    },
    project({ caller, ...rows }, release) {
      const projects = release.filter(rows.projects, project => project.projectId as ProjectId, EXPORT);
      // The last run may belong to a project the schedule has left and the caller may no longer export.
      const released = <T extends { projectId: string }>(result: T | null) => result && (release.filter([result], value => value.projectId as ProjectId, EXPORT)[0] ?? null);
      return checked("user_backup.overview", { ...rows, projects, targets: projects.length ? rows.targets : [],
        schedules: mine(release, rows.schedules, schedule => schedule.projectId, schedule => schedule.owner as StoredPrincipal)
          .map(schedule => ({ ...schedule, lastResult: released(schedule.lastResult), own: sameRelation({ kind: "schedule", owner: schedule.owner as StoredPrincipal }, { kind: "schedule", owner: caller }) })) });
    },
  };

  const status: UserBackupOperations["user_backup.status"] = {
    id: "user_backup.status", kind: "read", excludedListeners, parse: parse("user_backup.status"), resources: none, requirement: OWN_ITEMS,
    publicKeys: ["results", "nextCursor"],
    read: input => ({ input, rows: synchronous(ports().results(), "user_backups_not_synchronous") }),
    project({ input, rows }, release) {
      const visible = mine(release, rows, row => row.result.projectId, row => row.owner).map(row => row.result)
        .filter(result => input.scheduleId === undefined || result.scheduleId === input.scheduleId);
      const { items, nextCursor } = pageAfter(visible, result => result.executionId, input);
      return checked("user_backup.status", { results: items, nextCursor });
    },
  };

  const artifact: Read<"user_backup.artifact"> = {
    id: "user_backup.artifact", kind: "read", excludedListeners, parse: parse("user_backup.artifact"),
    resources: input => ({ schedule: scheduleExecutionRef(input.executionId) }),
    requirement: { require: allOf(onProject(EXPORT, "schedule"), onProject(ATTACHMENTS, "schedule"), scheduleOwner("schedule")) },
    publicKeys: ["executionId", "scheduleId", "projectId", "scope", "version", "dueAt", "data"],
    read: input => ports().artifact(input.executionId),
    project(raw, release) {
      const value = checked("user_backup.artifact", raw), { projectId, ref } = release.resources.schedule;
      if (value.projectId !== projectId || value.data.project.id !== projectId || scheduleExecutionRef(value.executionId).id !== ref.id) throw invalidResult();
      return value;
    },
  };

  const save: Mutation<"user_backup.save"> = {
    id: "user_backup.save", kind: "mutation", excludedListeners, retain: true, parse: parse("user_backup.save"),
    // The project the schedule will have, and the schedule with the project and owner it has now.
    resources: input => ({
      project: { kind: "project", id: input.projectId },
      schedule: input.scheduleId === undefined ? vacantScheduleRef(input.projectId) : scheduleRef(input.scheduleId),
    }),
    requirement: { require: allOf(onProject(EXPORT, "project"), onProject(ATTACHMENTS, "project"), onProject(EXPORT, "schedule"), onProject(ATTACHMENTS, "schedule"), scheduleOwner("schedule")) },
    transitions: ["schedule"],
    publicKeys: ["scheduleId", "projectId", "version"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input, scope: AdmittedCommitScope) {
        const { owner, ...saved } = synchronous(ports().save(input, durablePrincipal(scope.authority), scope.commit), "user_backups_not_synchronous");
        const value = checked("user_backup.save", saved);
        if (value.projectId !== input.projectId || (input.scheduleId === undefined ? value.version !== 1 : value.scheduleId !== input.scheduleId || value.version !== input.expectedVersion! + 1)) throw invalidResult();
        const kept = input.scheduleId === undefined ? { kind: "schedule" as const, owner: durablePrincipal(scope.authority) } : scope.resources.schedule.relation;
        if (!sameRelation({ kind: "schedule", owner }, kept)) throw invalidResult();
        // A new schedule leaves its vacant place as it was: the next one is created from the same place.
        scope.transition("schedule", input.scheduleId === undefined ? { kind: "unchanged" }
          : { kind: "changed", projectId: input.projectId as ProjectId, relation: { kind: "schedule", owner }, version: value.version });
        return value;
      },
    },
    project(raw, release) {
      const value = checked("user_backup.save", raw);
      if (value.projectId !== release.resources.project.ref.id) throw invalidResult();
      return value;
    },
  };

  const recoveryList: Read<"user_export.recovery_list"> = {
    id: "user_export.recovery_list", kind: "read", excludedListeners, parse: parse("user_export.recovery_list"), resources: none, requirement: RECOVERY,
    publicKeys: ["items", "nextCursor"],
    read: input => pageAfter(synchronous(ports().recoverable(), "user_backups_not_synchronous"), item => item.executionId, input),
    project: value => checked("user_export.recovery_list", value),
  };
  const recoveryPreview: Read<"user_export.recovery_preview"> = {
    id: "user_export.recovery_preview", kind: "read", excludedListeners, parse: parse("user_export.recovery_preview"), resources: none, requirement: RECOVERY,
    publicKeys: ["executionId", "state", "recoveryState", "dueAt", "finishedAt", "bytes", "staging", "eligible", "confirmation"],
    read(input) {
      const value = checked("user_export.recovery_preview", ports().recoveryPreview(input.executionId));
      if (value.executionId !== input.executionId) throw invalidResult();
      return value;
    },
    project: value => checked("user_export.recovery_preview", value),
  };
  const recoveryCleanup: Mutation<"user_export.recovery_cleanup"> = {
    id: "user_export.recovery_cleanup", kind: "mutation", excludedListeners, retain: true, parse: parse("user_export.recovery_cleanup"), resources: none, requirement: RECOVERY,
    publicKeys: ["executionId", "bytes"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input, scope: AdmittedCommitScope) {
        const value = checked("user_export.recovery_cleanup", ports().recoveryCleanup(input, scope.commit));
        if (value.executionId !== input.executionId) throw invalidResult();
        return value;
      },
    },
    project: value => checked("user_export.recovery_cleanup", value),
  };

  return Object.freeze({
    "user_backup.overview": Object.freeze(overview),
    "user_backup.save": Object.freeze(save),
    "user_backup.status": Object.freeze(status),
    "user_backup.artifact": Object.freeze(artifact),
    "user_export.recovery_list": Object.freeze(recoveryList),
    "user_export.recovery_preview": Object.freeze(recoveryPreview),
    "user_export.recovery_cleanup": Object.freeze(recoveryCleanup),
  });
}
