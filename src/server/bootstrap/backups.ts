import type { AuthenticationMode, ErrorCategory } from "@/shared/contracts/operations";
import { BACKUP_DESTINATION_ID } from "@/shared/contracts/backup-operations";
import type { BackupCopyDto } from "@/shared/contracts/backup-results";
import { databaseAdmissionFailure } from "../database-admission";
import { BackupError, type BackupOperations, type BackupOwner, type RestoreOperations, type RestoreStatus } from "../modules/backups";
import { decideForPrincipal, installation, OperationError, sqliteGrants, type BackupOperationPorts, type StoredPrincipal } from "../modules/operations";
import { RestoreRequestError } from "../restore-requests";
import type { SqliteStateStore } from "../sqlite-store";

const MANAGE = Object.freeze({ require: installation("backups:manage") });

/**
 * Whether the principal of an accepted copy or restore still holds
 * `backups:manage`, on the grants and the mode of the phase that asks. No
 * credential or session is kept with the work, and a refusal never falls back
 * to installation authority.
 */
export function backupOwnerPermitted(store: Pick<SqliteStateStore, "accountGrantsReader">, mode: () => string): (owner: BackupOwner) => boolean {
  return owner => decideForPrincipal({
    principal: owner as StoredPrincipal, requirement: MANAGE, resources: {}, grants: sqliteGrants(store.accountGrantsReader())(),
    now: Date.now(), mode: mode() as AuthenticationMode, listener: "api",
  }).allowed;
}

const FAILURE = {
  backup_forbidden: ["forbidden", "backup_forbidden"], backup_busy: ["busy", "backup_busy"], backup_limit: ["conflict", "backup_limit"],
  backup_invalid: ["conflict", "backup_invalid"], backup_failed: ["unavailable", "backup_failed"], backup_missing: ["not_found", "backup_not_found"],
  backup_destination: ["conflict", "backup_destination_not_configured"],
} as const satisfies Record<BackupError["code"], readonly [ErrorCategory, string]>;
const REQUEST = { conflict: "backup_request_conflict", changed: "backup_changed", invalid: "backup_invalid", limit: "backup_limit_restore_history" } as const satisfies Record<RestoreRequestError["code"], string>;

/** Only fixed codes leave the backups: a failure of a file, of SQLite or of the remote repository names host data. */
export function backupFailure(error: unknown): unknown {
  if (error instanceof OperationError || databaseAdmissionFailure(error)) return error;
  if (error instanceof RestoreRequestError) return new OperationError("conflict", REQUEST[error.code]);
  if (!(error instanceof BackupError)) return new OperationError("unavailable", "backup_failed");
  const [category, reason] = FAILURE[error.code];
  return new OperationError(category, error.limit ? `${reason}_${error.limit.reason}` : reason);
}
function answered<T>(action: () => T): T { try { return action(); } catch (error) { throw backupFailure(error); } }
async function settled<T>(action: () => Promise<T>): Promise<T> { try { return await action(); } catch (error) { throw backupFailure(error); } }

const policyRefusal = () => new OperationError("conflict", "backup_policy");
const offlineOnly = () => new OperationError("conflict", "backup_offline_required");

/** The ports of the installation backups on a running controller (D3-11). */
export function backupPorts(backups: BackupOperations, restores: RestoreOperations): BackupOperationPorts {
  /** `--backup-ui-actions` is what the operator allows over the network, beside the permission. The local operator is not limited by it. */
  const allowed = (action: "create" | "restore", local: boolean) => { if (!local && !backups.policy.uiActions.includes(action)) throw policyRefusal(); };
  const remote = () => { if (!backups.remote.enabled) throw new OperationError("conflict", "remote_backup_not_configured"); return backups.remote; };
  const copyOf = ({ id, createdAt, sizeBytes, compatibility, verification, protected: kept }: BackupCopyDto) => ({ id, createdAt, sizeBytes, compatibility, verification, protected: kept });
  return {
    overview: () => answered(() => {
      const { policy: { uiActions, destinationConfigured, ...policy }, schedule, copies, operations } = backups.overview();
      return { policy: { ...policy, destinations: destinationConfigured ? [{ id: BACKUP_DESTINATION_ID }] : [], networkActions: [...uiActions] }, schedule, copies: copies.map(copyOf), operations };
    }),
    create: ({ path }, { owner, key, local }, commit) => answered(() => {
      allowed("create", local);
      return backups.create(owner as BackupOwner, key, path, commit);
    }),
    preview: (backupId, signal) => settled(async () => {
      const { backup, manifest } = await restores.preview(backupId, signal);
      return {
        backup: copyOf(backup), scope: "entire-installation", applicationVersion: manifest.applicationVersion, schemaVersion: manifest.database.schemaVersion, attachments: manifest.attachments.length,
        invalidatesCredentials: true, stopsManagedProcessesAndTests: true, needsOperatorOnHost: true,
      };
    }),
    restore: ({ backupId }, { owner, key, local }, commit, signal) => settled(async () => {
      allowed("restore", local);
      // A copy outside the catalogue is restored with the controller stopped.
      if (backupId === undefined) throw offlineOnly();
      return restoreDto(await restores.accept({ owner: owner as BackupOwner, backupId, key }, commit, signal));
    }),
    status: request => answered(() => {
      if ("owner" in request) {
        const { owner, key } = request as { owner: BackupOwner; key: string };
        return request.request === "create" ? { kind: "create", ...backups.status({ requester: owner, key }) } : { kind: "restore", ...restoreDto(restores.status({ owner, key })) };
      }
      try { return { kind: "create", ...backups.status(request) }; }
      catch (error) { if (!(error instanceof BackupError && error.code === "backup_missing")) throw error; }
      return { kind: "restore", ...restoreDto(restores.status(request)) };
    }),
    monitor: () => answered(() => backups.monitorMetadata()),
    remoteStatus: () => answered(() => backups.remote.status()),
    remoteReupload: ({ backupId }, local, commit) => answered(() => { allowed("create", local); return remote().reupload(backupId, commit); }),
    remoteRetry: ({ backupId, generation }, local, commit) => answered(() => { allowed("create", local); return remote().retry(backupId, generation, commit); }),
    remoteRebind: async () => { throw offlineOnly(); },
  };
}
const restoreDto = ({ operationId, backupId, state, createdAt }: RestoreStatus) => ({ operationId, backupId, state, createdAt });
