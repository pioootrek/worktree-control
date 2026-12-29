import { types } from "node:util";

/**
 * The only codes a diagnostic may repeat: each is a literal here, so nothing an error carries is ever shown because of
 * how it looks. A code missing from this list is not reported at all. A leaf: it imports no database adapter.
 */
const KNOWN_CODES: ReadonlySet<string> = new Set([
  // The security fence (`SecurityFenceCode`).
  "security_fence_backup_failed", "security_fence_establishment_required", "security_fence_operator_collision", "security_fence_owner_running",
  "security_fence_pending", "security_fence_preflight_changed", "security_fence_recovery_required", "security_fence_rehearsal_failed",
  // Provider cleanup that was not confirmed (`ProviderAdminError`, `AuthenticationProviderError`).
  "disposal_unconfirmed",
  // The operating system, as Node names its errors.
  "EACCES", "EADDRINUSE", "EADDRNOTAVAIL", "EAGAIN", "EBADF", "EBUSY", "ECONNREFUSED", "ECONNRESET", "EDQUOT", "EEXIST", "EFBIG", "EINTR", "EINVAL", "EIO",
  "EISDIR", "ELOOP", "EMFILE", "ENAMETOOLONG", "ENFILE", "ENODEV", "ENOENT", "ENOMEM", "ENOSPC", "ENOTCONN", "ENOTDIR", "ENOTEMPTY", "ENOTSUP", "ENXIO",
  "EPERM", "EPIPE", "EROFS", "ESRCH", "ESTALE", "ETIMEDOUT", "EXDEV",
  // SQLite: the primary results that are failures, and the extended results the driver reports for them.
  "SQLITE_ABORT", "SQLITE_ABORT_ROLLBACK", "SQLITE_AUTH",
  "SQLITE_BUSY", "SQLITE_BUSY_RECOVERY", "SQLITE_BUSY_SNAPSHOT",
  "SQLITE_CANTOPEN", "SQLITE_CANTOPEN_CONVPATH", "SQLITE_CANTOPEN_DIRTYWAL", "SQLITE_CANTOPEN_FULLPATH", "SQLITE_CANTOPEN_ISDIR", "SQLITE_CANTOPEN_NOTEMPDIR",
  "SQLITE_CANTOPEN_SYMLINK",
  "SQLITE_CONSTRAINT", "SQLITE_CONSTRAINT_CHECK", "SQLITE_CONSTRAINT_COMMITHOOK", "SQLITE_CONSTRAINT_DATATYPE", "SQLITE_CONSTRAINT_FOREIGNKEY",
  "SQLITE_CONSTRAINT_FUNCTION", "SQLITE_CONSTRAINT_NOTNULL", "SQLITE_CONSTRAINT_PINNED", "SQLITE_CONSTRAINT_PRIMARYKEY", "SQLITE_CONSTRAINT_ROWID",
  "SQLITE_CONSTRAINT_TRIGGER", "SQLITE_CONSTRAINT_UNIQUE", "SQLITE_CONSTRAINT_VTAB",
  "SQLITE_CORRUPT", "SQLITE_CORRUPT_INDEX", "SQLITE_CORRUPT_SEQUENCE", "SQLITE_CORRUPT_VTAB",
  "SQLITE_ERROR", "SQLITE_ERROR_MISSING_COLLSEQ", "SQLITE_ERROR_RETRY", "SQLITE_ERROR_SNAPSHOT",
  "SQLITE_FORMAT", "SQLITE_FULL", "SQLITE_INTERNAL", "SQLITE_INTERRUPT",
  "SQLITE_IOERR", "SQLITE_IOERR_ACCESS", "SQLITE_IOERR_AUTH", "SQLITE_IOERR_BEGIN_ATOMIC", "SQLITE_IOERR_BLOCKED", "SQLITE_IOERR_CHECKRESERVEDLOCK",
  "SQLITE_IOERR_CLOSE", "SQLITE_IOERR_COMMIT_ATOMIC", "SQLITE_IOERR_CONVPATH", "SQLITE_IOERR_CORRUPTFS", "SQLITE_IOERR_DATA", "SQLITE_IOERR_DELETE",
  "SQLITE_IOERR_DELETE_NOENT", "SQLITE_IOERR_DIR_CLOSE", "SQLITE_IOERR_DIR_FSYNC", "SQLITE_IOERR_FSTAT", "SQLITE_IOERR_FSYNC", "SQLITE_IOERR_GETTEMPPATH",
  "SQLITE_IOERR_IN_PAGE", "SQLITE_IOERR_LOCK", "SQLITE_IOERR_MMAP", "SQLITE_IOERR_NOMEM", "SQLITE_IOERR_RDLOCK", "SQLITE_IOERR_READ",
  "SQLITE_IOERR_ROLLBACK_ATOMIC", "SQLITE_IOERR_SEEK", "SQLITE_IOERR_SHMLOCK", "SQLITE_IOERR_SHMMAP", "SQLITE_IOERR_SHMOPEN", "SQLITE_IOERR_SHMSIZE",
  "SQLITE_IOERR_SHORT_READ", "SQLITE_IOERR_TRUNCATE", "SQLITE_IOERR_UNLOCK", "SQLITE_IOERR_VNODE", "SQLITE_IOERR_WRITE",
  "SQLITE_LOCKED", "SQLITE_LOCKED_SHAREDCACHE", "SQLITE_LOCKED_VTAB",
  "SQLITE_MISMATCH", "SQLITE_MISUSE", "SQLITE_NOLFS", "SQLITE_NOMEM", "SQLITE_NOTADB", "SQLITE_NOTFOUND", "SQLITE_PERM", "SQLITE_PROTOCOL", "SQLITE_RANGE",
  "SQLITE_READONLY", "SQLITE_READONLY_CANTINIT", "SQLITE_READONLY_CANTLOCK", "SQLITE_READONLY_DBMOVED", "SQLITE_READONLY_DIRECTORY",
  "SQLITE_READONLY_RECOVERY", "SQLITE_READONLY_ROLLBACK",
  "SQLITE_SCHEMA", "SQLITE_TOOBIG",
]);

/** Levels of `cause` and `errors`, the error itself being the first. */
const MAX_DEPTH = 8;
/** Members read of one aggregate. */
const MAX_WIDTH = 32;
/** Errors examined in all. */
const MAX_ERRORS = 128;
/** Codes reported, which also bounds the length of every line made of them. */
const MAX_CODES = 8;

/** The value of an own data property. An accessor is never run and an inherited value is never read. */
function own(value: object, key: string): unknown {
  const property = Object.getOwnPropertyDescriptor(value, key);
  return property && "value" in property ? property.value : undefined;
}

/** The first members of an own `errors` array. */
function members(value: unknown): unknown[] {
  if (types.isProxy(value) || !Array.isArray(value)) return [];
  return Array.from({ length: Math.min(value.length, MAX_WIDTH) }, (_, index) => own(value, String(index)));
}

/**
 * The distinct known codes of an error, its causes and the members of its aggregates, nearest first: a whole level is
 * read before the next, so one wide or deep branch hides no other near the top. Bounded in depth, width, errors and
 * codes; what lies beyond a bound is left out. Never throws and never runs code of the error: a proxy is skipped whole.
 */
export function diagnosticCodes(error: unknown): readonly string[] {
  const codes = new Set<string>(), seen = new Set<object>();
  let level: unknown[] = [error];
  for (let depth = 0; depth < MAX_DEPTH && level.length > 0; depth++) {
    const next: unknown[] = [];
    for (const value of level) {
      if (typeof value !== "object" || value === null || types.isProxy(value) || seen.has(value)) continue;
      if (seen.size >= MAX_ERRORS || codes.size >= MAX_CODES) return [...codes];
      seen.add(value);
      const code = own(value, "code");
      if (typeof code === "string" && KNOWN_CODES.has(code)) codes.add(code);
      next.push(own(value, "cause"), ...members(own(value, "errors")));
    }
    level = next;
  }
  return [...codes];
}

/** The first known code of an error or its causes (see {@link diagnosticCodes}), or null. */
export function diagnosticCode(error: unknown): string | null {
  return diagnosticCodes(error)[0] ?? null;
}
