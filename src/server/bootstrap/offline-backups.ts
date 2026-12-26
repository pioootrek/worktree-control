import type { BackupInput } from "@/shared/contracts/backup-operations";
import type { BackupResult } from "@/shared/contracts/backup-results";
import type { PublicOperationError } from "@/shared/contracts/operations";
import type { ControllerLock } from "../controller-lock";
import { directAdmission } from "../database-admission";
import { loadResticConfiguration, ResticBackupTransport } from "../infrastructure/backups";
import { BACKUP_LIMITS, OwnedSqliteDatabase, readBoundedJson } from "../infrastructure/sqlite";
import { BackupError, BackupOperations, backupPolicySchema, rebindRemoteBackup, restoreOffline, type BackupOwner } from "../modules/backups";
import { createBackupOperations, mintOfflineContext, OperationError, OperationRunner, publicError, type BackupOperationPorts } from "../modules/operations";
import type { AppPaths } from "../paths";
import { backupFailure } from "./backups";

export type OfflineBackupRequest =
  | { operation: "backup.create"; input: BackupInput<"backup.create"> }
  | { operation: "backup.restore"; input: BackupInput<"backup.restore"> }
  | { operation: "backup.remote_rebind"; input: BackupInput<"backup.remote_rebind"> };
export type OfflineBackupOutcome = { ok: true; value: BackupResult<OfflineBackupRequest["operation"]> } | { ok: false; error: PublicOperationError };

const unserved = (): never => { throw new OperationError("unavailable", "backups_unavailable"); };

/**
 * The three backup operations of a stopped installation, for the operator that
 * holds the controller lock. They go through the same runner and definitions
 * as online, but over no store: the database may be damaged, older than this
 * release or fenced, and its accounts decide nothing here. Authority is the
 * held lock, checked again at each step up to the commit point.
 *
 * `key` names the request in its own durable record, which is what a repeated
 * restore resumes. The runner has nothing to retain it in offline.
 */
export async function runOfflineBackup(request: OfflineBackupRequest, key: string, options: { paths: AppPaths; lock: ControllerLock; applicationVersion: string }): Promise<OfflineBackupOutcome> {
  const { paths, lock, applicationVersion } = options;
  let source: OwnedSqliteDatabase | null = null, backups: BackupOperations | null = null;
  const settled = async <T>(action: () => Promise<T>): Promise<T> => { try { return await action(); } catch (error) { throw backupFailure(error); } };
  // The catalogue directory is an option of the running controller.
  const path = (input: { path?: string }) => { if (input.path === undefined) throw new BackupError("backup_destination", 409); return input.path; };
  const ports: BackupOperationPorts = {
    create(input, { owner }, commit) {
      try {
        const destination = path(input), opened = source = new OwnedSqliteDatabase(paths.databasePath);
        backups = new BackupOperations(backupPolicySchema.parse({ maxBytes: BACKUP_LIMITS.totalBytes }), {
          databasePath: paths.databasePath, attachmentDirectory: paths.knowledgeAttachmentDirectory, applicationVersion,
          source: opened, estimateBytes: () => opened.backupEstimateBytes(), permitted: () => lock.held(), maintenance: () => false, manageSchedule: false,
        });
        return backups.create(owner as BackupOwner, key, destination, commit);
      } catch (error) { throw backupFailure(error); }
    },
    restore: (input, { owner }, commit) => settled(() => restoreOffline({ database: paths.databasePath, attachments: paths.knowledgeAttachmentDirectory }, { owner: owner as BackupOwner, path: path(input), key }, commit)),
    remoteRebind: ({ from, targetConfigPath, generation }, commit) => settled(async () => {
      let transport: ResticBackupTransport;
      try { transport = new ResticBackupTransport(loadResticConfiguration(readBoundedJson(targetConfigPath, 16 * 1024, true))); }
      catch { throw new OperationError("invalid_request", "remote_configuration_invalid"); }
      try {
        return await rebindRemoteBackup({ databasePath: paths.databasePath, from, destinationId: transport.destinationId, generation }, async directory => {
          try { await transport.verifyRepository(directory); } catch { throw new OperationError("unavailable", "remote_repository_unverified"); }
        }, commit);
      } finally { await transport.close(); }
    }),
    overview: unserved, preview: unserved, status: unserved, monitor: unserved, remoteStatus: unserved, remoteReupload: unserved, remoteRetry: unserved,
  };
  const work = async (): Promise<OfflineBackupOutcome> => {
    const runner = new OperationRunner({
      admission: directAdmission, now: Date.now, observer: { streamDisposalFailed() { /* No stream runs here. */ } },
      resolver: { resolve: () => null, listProjects: () => [] }, grants: () => ({ accountKind: () => null, grantsFor: () => [] }),
    });
    // The mode only names the principal in the record: without a readable policy, full authority is the operator.
    const context = mintOfflineContext({ mode: "better-auth", lockHeld: () => lock.held() });
    const operations = createBackupOperations(ports);
    if (request.operation === "backup.restore") return await runner.run(operations["backup.restore"], context, request.input);
    if (request.operation === "backup.remote_rebind") return await runner.run(operations["backup.remote_rebind"], context, request.input);
    const accepted = await runner.run(operations["backup.create"], context, request.input);
    if (!accepted.ok || !backups) return accepted;
    // Nothing else will make this copy: wait for it and answer with its end.
    const running: BackupOperations = backups;
    await running.drain();
    const made = running.status({ operationId: accepted.value.operationId });
    // A script goes on after a success, so a copy that was not made is a failure of the command.
    if (made.state !== "succeeded") throw new BackupError(made.error === "backup_limit" ? "backup_limit" : "backup_failed", 503, made.limit);
    return { ok: true, value: made };
  };
  const outcome = await work().catch((error: unknown): OfflineBackupOutcome => ({ ok: false, error: publicError(backupFailure(error)) }));
  // A failure to close names files of the host, like any other: only its code leaves.
  try {
    try { await (backups as BackupOperations | null)?.close(); } finally { (source as OwnedSqliteDatabase | null)?.close(); }
  } catch (error) { return outcome.ok ? { ok: false, error: publicError(backupFailure(error)) } : outcome; }
  return outcome;
}
