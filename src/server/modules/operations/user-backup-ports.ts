import type { UserBackupInput } from "@/shared/contracts/user-backup-operations";
import type { UserBackupResult, UserExportResultDto, UserScheduleDto } from "@/shared/contracts/user-backup-results";
import type { StoredPrincipal } from "./requirements";

export interface UserBackupResolutionPorts {
  resolveSchedule(scheduleId: string): { projectId: string; owner: StoredPrincipal; version: number } | null;
  resolveExecution(executionId: string): { projectId: string; owner: StoredPrincipal } | null;
}

/**
 * D3-10. Every port is synchronous inside the admitted phase that took the
 * decision, and refuses with an `OperationError` whose reason is a fixed code.
 * The reads return every row with its owner; the operations filter. A write
 * calls `commit` once, immediately before its first change.
 */
export interface UserBackupOperationPorts extends UserBackupResolutionPorts {
  overview(caller: StoredPrincipal): Omit<UserBackupResult<"user_backup.overview">, "schedules"> & { schedules: Omit<UserScheduleDto, "own">[] };
  /** Newest first. */
  results(): { owner: StoredPrincipal; result: UserExportResultDto }[];
  artifact(executionId: string): UserBackupResult<"user_backup.artifact">;
  /** `owner` becomes the owner of a new schedule and is ignored for an existing one. */
  save(input: UserBackupInput<"user_backup.save">, owner: StoredPrincipal, commit: () => void): { scheduleId: string; projectId: string; version: number; owner: StoredPrincipal };
  /** Oldest first. */
  recoverable(): UserBackupResult<"user_export.recovery_list">["items"];
  recoveryPreview(executionId: string): UserBackupResult<"user_export.recovery_preview">;
  recoveryCleanup(input: UserBackupInput<"user_export.recovery_cleanup">, commit: () => void): UserBackupResult<"user_export.recovery_cleanup">;
}
