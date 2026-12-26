import type { BackupInput } from "@/shared/contracts/backup-operations";
import type { BackupResult } from "@/shared/contracts/backup-results";
import type { StoredPrincipal } from "./requirements";

/** Who asked for a copy or a restore, as its durable record keeps it. */
export interface BackupRequestIdentity {
  readonly owner: StoredPrincipal;
  /** The caller's idempotency key, or a fresh one; `backup.status` finds the request by it. */
  readonly key: string;
  /**
   * The local operator, on the private socket or offline. The deployment's
   * `--backup-ui-actions` limits the network alone, and only this caller may
   * name a host path.
   */
  readonly local: boolean;
}

/**
 * D3-11, dispositions 9. A port refuses with an `OperationError` whose reason
 * is a fixed code: a message of the filesystem, of SQLite or of the remote
 * repository names host data and never leaves it. A write calls `commit` once,
 * after its own checks and immediately before its first durable change.
 */
export interface BackupOperationPorts {
  overview(): BackupResult<"backup.overview">;
  /** Synchronous. Accepts the copy; it is made later, when the owner is decided on again. */
  create(input: BackupInput<"backup.create">, request: BackupRequestIdentity, commit: () => void): BackupResult<"backup.create">;
  /** Outside admission. Verifies the whole copy and stores nothing; stops when `signal` aborts. */
  preview(backupId: string, signal: AbortSignal): Promise<BackupResult<"backup.preview">>;
  /**
   * Outside admission. Verifies the copy until `signal` aborts, then `commit`, then records the
   * request. On a running controller the replacement starts after the answer
   * has settled (`backup.restore` in the runtime's `settled`).
   */
  restore(input: BackupInput<"backup.restore">, request: BackupRequestIdentity, commit: () => Promise<void>, signal?: AbortSignal): Promise<BackupResult<"backup.restore">>;
  status(request: { operationId: string } | { owner: StoredPrincipal; key: string; request: "create" | "restore" }): BackupResult<"backup.status">;
  monitor(): BackupResult<"backup.monitor">;
  remoteStatus(): BackupResult<"backup.remote_status">;
  remoteReupload(input: BackupInput<"backup.remote_reupload">, local: boolean, commit: () => void): BackupResult<"backup.remote_reupload">;
  remoteRetry(input: BackupInput<"backup.remote_retry">, local: boolean, commit: () => void): BackupResult<"backup.remote_retry">;
  /** Offline alone: outside admission, under the held controller lock. */
  remoteRebind(input: BackupInput<"backup.remote_rebind">, commit: () => Promise<void>): Promise<BackupResult<"backup.remote_rebind">>;
}
