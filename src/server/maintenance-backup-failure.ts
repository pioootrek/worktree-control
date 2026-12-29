/**
 * Why a maintenance backup failed, as one of a few fixed categories that are
 * safe to show to the offline operator. The categories of the pre-upgrade and
 * the pre-establishment backup are decided here and nowhere else.
 *
 * The evidence is explicit: the stage the backup's own code recorded for the
 * very error it threw, and codes from the fixed lists below. No message, name,
 * class or other text of a failure is read for it, and none is returned. The
 * failure itself stays as it was thrown; it is the internal cause.
 *
 * A leaf: it imports nothing, so the backup, its SQLite binding and the CLI
 * can all use it.
 */

/**
 * - `destination`: the backup directory or the new backup's path is refused
 *   (mode, owner, a writable ancestor, a file in its place, an existing entry,
 *   a path that cannot be created);
 * - `capacity`: no free space or quota;
 * - `io`: another host fault: a disk, memory, descriptor, lock or permission;
 * - `validation`: the snapshot, manifest or attachments are refused, or the
 *   tree is not this run's;
 * - `unknown`: none of these is proven.
 */
export const MAINTENANCE_BACKUP_CATEGORIES = Object.freeze(["destination", "capacity", "io", "validation", "unknown"] as const);
export type MaintenanceBackupCategory = typeof MAINTENANCE_BACKUP_CATEGORIES[number];
/** For an output: only a category of the closed list, whatever an object carries in its place. */
export function isMaintenanceBackupCategory(value: unknown): value is MaintenanceBackupCategory {
  return (MAINTENANCE_BACKUP_CATEGORIES as readonly unknown[]).includes(value);
}

const NO_SPACE: ReadonlySet<unknown> = new Set(["ENOSPC", "EDQUOT", "SQLITE_FULL", "SQLITE_IOERR_SHMSIZE"]);
/** The host's faults, at whatever stage they strike. */
const HOST_FAULT: ReadonlySet<unknown> = new Set([
  "EIO", "ENXIO", "ENODEV", "ENOMEM", "EMFILE", "ENFILE", "EBUSY", "EAGAIN", "EINTR", "ETIMEDOUT", "ESTALE", "EFBIG",
  "SQLITE_NOMEM", "SQLITE_PERM", "SQLITE_PROTOCOL", "SQLITE_BUSY", "SQLITE_BUSY_RECOVERY", "SQLITE_BUSY_SNAPSHOT",
  "SQLITE_LOCKED", "SQLITE_LOCKED_SHAREDCACHE", "SQLITE_LOCKED_VTAB",
  "SQLITE_CANTOPEN", "SQLITE_CANTOPEN_CONVPATH", "SQLITE_CANTOPEN_DIRTYWAL", "SQLITE_CANTOPEN_FULLPATH", "SQLITE_CANTOPEN_ISDIR",
  "SQLITE_CANTOPEN_NOTEMPDIR", "SQLITE_CANTOPEN_SYMLINK",
  "SQLITE_READONLY", "SQLITE_READONLY_CANTINIT", "SQLITE_READONLY_CANTLOCK", "SQLITE_READONLY_DBMOVED", "SQLITE_READONLY_DIRECTORY",
  "SQLITE_READONLY_RECOVERY", "SQLITE_READONLY_ROLLBACK",
  "SQLITE_IOERR", "SQLITE_IOERR_ACCESS", "SQLITE_IOERR_AUTH", "SQLITE_IOERR_BEGIN_ATOMIC", "SQLITE_IOERR_BLOCKED",
  "SQLITE_IOERR_CHECKRESERVEDLOCK", "SQLITE_IOERR_CLOSE", "SQLITE_IOERR_COMMIT_ATOMIC", "SQLITE_IOERR_CONVPATH", "SQLITE_IOERR_CORRUPTFS",
  "SQLITE_IOERR_DATA", "SQLITE_IOERR_DELETE", "SQLITE_IOERR_DELETE_NOENT", "SQLITE_IOERR_DIR_CLOSE", "SQLITE_IOERR_DIR_FSYNC",
  "SQLITE_IOERR_FSTAT", "SQLITE_IOERR_FSYNC", "SQLITE_IOERR_GETTEMPPATH", "SQLITE_IOERR_IN_PAGE", "SQLITE_IOERR_LOCK", "SQLITE_IOERR_MMAP",
  "SQLITE_IOERR_NOMEM", "SQLITE_IOERR_RDLOCK", "SQLITE_IOERR_READ", "SQLITE_IOERR_ROLLBACK_ATOMIC", "SQLITE_IOERR_SEEK",
  "SQLITE_IOERR_SHMLOCK", "SQLITE_IOERR_SHMMAP", "SQLITE_IOERR_SHMOPEN", "SQLITE_IOERR_SHORT_READ", "SQLITE_IOERR_TRUNCATE",
  "SQLITE_IOERR_UNLOCK", "SQLITE_IOERR_VNODE", "SQLITE_IOERR_WRITE",
]);
/** A refused access: what is wrong with the destination while it is checked or created, a host fault anywhere else. */
const NO_ACCESS: ReadonlySet<unknown> = new Set(["EACCES", "EPERM", "EROFS"]);
/** SQLite's own verdict on a database's content. */
const BAD_CONTENT: ReadonlySet<unknown> = new Set(["SQLITE_CORRUPT", "SQLITE_CORRUPT_INDEX", "SQLITE_CORRUPT_SEQUENCE", "SQLITE_CORRUPT_VTAB", "SQLITE_NOTADB"]);
/** How far a chain of causes is followed; it also ends a cycle. */
const CAUSE_DEPTH = 8;

/** A stage at which a failure without a code of the host's has one meaning. */
export type MaintenanceBackupStage = "destination" | "validation";
/** Beside the errors, not on them: nothing about a thrown error changes, and no error can claim a stage. */
const stages = new WeakMap<object, MaintenanceBackupStage>();
/** Records the stage an error was thrown at, unless an inner stage already did, and returns the same error. */
export function atBackupStage<T>(stage: MaintenanceBackupStage, error: T): T {
  if (typeof error === "object" && error !== null && !stages.has(error)) stages.set(error, stage);
  return error;
}
/** Runs one stage. Its failure is rethrown as it is, recorded unless `applies` says that it does not tell of the stage. */
export function backupStage<T>(stage: MaintenanceBackupStage, run: () => T, applies: (error: unknown) => boolean = () => true): T {
  try { return run(); } catch (error) {
    let recorded = false;
    try { recorded = applies(error); } catch { /* A failure that cannot be examined proves no stage, and stays the one thrown. */ }
    throw recorded ? atBackupStage(stage, error) : error;
  }
}

/** The failure's own `code`, read as {@link maintenanceBackupCategory} reads it: undefined for a getter or an inherited value. Never throws. */
export function backupFailureCode(error: unknown): unknown {
  return typeof error === "object" && error !== null ? own(error, "code") : undefined;
}

/** An own data property; never a getter, an inherited value or a proxy's exception. */
function own(value: object, key: "cause" | "code"): unknown {
  try { return Object.getOwnPropertyDescriptor(value, key)?.value; } catch { return undefined; }
}

/**
 * What to throw after a failure and its cleanup: the failure itself, or, when
 * the cleanup fails too, both in one error whose `cause` is the first. The
 * cleanup's failure never replaces the first one nor decides its category.
 * That error's message is fixed text; those of the two stay on them.
 */
export function afterCleanup(error: unknown, cleanup: () => void): unknown {
  try { cleanup(); return error; } catch (cleanupError) {
    return new AggregateError([error, cleanupError], "The backup failed, and its cleanup failed too.", { cause: error });
  }
}
/** Runs `run`, then `cleanup` in every case, and keeps the first failure as {@link afterCleanup} does. */
export function withCleanup<T>(run: () => T, cleanup: () => void): T {
  let result: T;
  try { result = run(); } catch (error) { throw afterCleanup(error, cleanup); }
  cleanup();
  return result;
}

/**
 * The category of a failed maintenance backup, from the failure and at most
 * {@link CAUSE_DEPTH} errors of its chain of causes. Lack of space decides
 * first and another host fault second, at any stage; then the recorded stage.
 */
export function maintenanceBackupCategory(error: unknown): MaintenanceBackupCategory {
  let host = false, denied = false, content = false, stage: MaintenanceBackupStage | undefined;
  for (let current = error, depth = 0; depth < CAUSE_DEPTH && typeof current === "object" && current !== null; current = own(current, "cause"), depth++) {
    const code = own(current, "code");
    if (NO_SPACE.has(code)) return "capacity";
    host ||= HOST_FAULT.has(code);
    denied ||= NO_ACCESS.has(code);
    content ||= BAD_CONTENT.has(code);
    stage ??= stages.get(current);
  }
  if (host) return "io";
  if (stage === "destination") return "destination";
  if (denied) return "io";
  return stage === "validation" || content ? "validation" : "unknown";
}
