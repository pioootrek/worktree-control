import { join } from "node:path";
import { acquireDatabaseOwnership, getOwnedRestoreStatus } from "@/server/infrastructure/sqlite";
import { assertNoUnfinishedControllerRestoreRequests } from "@/server/restore-requests";
import { BackupError } from "./policy";
import { assertNoUnfinishedBackupHandoff } from "./restore-operations";
import { prepareRemoteRebind } from "./remote-records";

export interface RemoteRebind { databasePath: string; from: string; destinationId: string; generation: number }

/**
 * Continues the remote copies in another repository. The caller holds the
 * controller lock. An unfinished restore is refused under the canonical
 * database lock, before the new repository is contacted; the change is checked
 * before `commit`, the caller's last decision, and written right after it.
 */
export async function rebindRemoteBackup(input: RemoteRebind, authenticate: (directory: string) => Promise<void>, commit: () => Promise<void>): Promise<{ destinationId: string; generation: number; archivedRepositories: number; newTargetInitiallyProtected: false }> {
  const inspect = (path: string) => {
    const restore = getOwnedRestoreStatus(path);
    if (restore && restore.state !== "verified") throw new BackupError("backup_busy", 409);
    const terminal = assertNoUnfinishedBackupHandoff(path);
    try { assertNoUnfinishedControllerRestoreRequests(path, terminal); } catch { throw new BackupError("backup_busy", 409); }
  };
  const ownership = acquireDatabaseOwnership(input.databasePath, { inspectOnly: true, inspect });
  try {
    const directory = `${ownership.path}.backup-operations`;
    const { ledger, write } = prepareRemoteRebind(join(directory, "remote.json"), input.from, input.destinationId, input.generation);
    await authenticate(directory);
    await commit();
    write();
    return { destinationId: ledger.destinationId, generation: ledger.rebindGeneration, archivedRepositories: ledger.archives.length, newTargetInitiallyProtected: false };
  } finally { ownership.lock.release(); }
}
