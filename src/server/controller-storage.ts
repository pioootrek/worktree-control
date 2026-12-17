import { SqliteStateStore } from "./infrastructure/sqlite";
import type { ControllerLock } from "./controller-lock";

export interface MigrationBackupOptions {
  /**
   * Deprecated: accepted because installed service definitions carry it, but
   * ordinary startup no longer migrates an existing database, so it takes no
   * copy. Backups are taken by `auth fence establish --backup-dir` and
   * `upgrade apply --backup-dir`. Start prints {@link MIGRATION_BACKUP_DEPRECATION}.
   */
  backupBeforeMigration: boolean;
  backupDirectory?: string;
}

/** The one notice start prints when `--backup-before-migration` is given. */
export const MIGRATION_BACKUP_DEPRECATION = "--backup-before-migration is deprecated and takes no copy: startup no longer migrates an existing database. Backups are taken by auth fence establish --backup-dir and upgrade apply --backup-dir.";

/**
 * The controller's ordinary opening of its store, and that of every offline
 * command that holds the controller lock. The store admits only a database
 * that is current (trusted fence, supported schema, complete upgrade marker)
 * or fresh; anything else is refused before anything is written to the
 * database (`upgrade_required` or a security fence refusal), and no copy is
 * taken here. Under `controllerLock` and the database owner lock, an ordinary
 * prepared E1 that committed is confirmed first (`SqliteStateStore.open`).
 */
export function openControllerStore(databasePath: string, controllerLock: ControllerLock): SqliteStateStore {
  return SqliteStateStore.open(databasePath, controllerLock);
}

/**
 * The ordinary opening of `service install`'s pre-bootstrap: the same admission
 * as {@link openControllerStore}, so an installation that needs the upgrade,
 * fence establishment or recovery refuses here, before a token is issued or a
 * service definition changes.
 */
export function openCurrentControllerStore(databasePath: string, controllerLock: ControllerLock): SqliteStateStore {
  return SqliteStateStore.open(databasePath, controllerLock);
}
