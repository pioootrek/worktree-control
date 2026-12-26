import { SecurityFence } from "./security-fence";
import { ExclusiveSqliteConnection } from "./exclusive-connection";
import { OwnedSqliteDatabase } from "./owned-database";
import { RemoteConnectionQueries } from "./remote-connection-queries";

/**
 * The read-only remote recovery inspection: an ordinary opening, so the
 * admission check runs (fence first, then the version and the upgrade marker)
 * before anything reads a row; inspection-only ownership refuses an
 * unfinished restore instead of recovering it. No content is written; SQLite
 * may leave an empty `-wal` and a `-shm` beside the database, which a read-only
 * connection cannot remove.
 */
export function openRemoteRecoveryInspection(path: string) {
  const owner = new OwnedSqliteDatabase(path, false, undefined, { inspectOnly: true, ordinary: true });
  try {
    const core=new ExclusiveSqliteConnection(owner.database,{},SecurityFence.attach(owner.canonicalPath,owner.database,false)).core;
    return {
      connection: new RemoteConnectionQueries(core),
      close() { owner.close(); },
    };
  } catch (error) { owner.close(); throw error; }
}
