import { closeSync, existsSync, fsyncSync, lstatSync, openSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import Database from "better-sqlite3";
import { acquireControllerLock, heldControllerLock, type ControllerLock } from "@/server/controller-lock";
import { privateDirectory, privateFile, syncDirectory } from "../../private-storage";
import { inspectSchema, SchemaHistoryMismatchError, snapshotAttachments, type SchemaInspection } from "./schema-inspection";
import { getOwnedRestoreStatus, recoverOwnedRestore, restoreRoot } from "./restore-recovery";
import { validateDatabase } from "./database-validation";
import { intermediateSource, schemaTarget } from "./migration-registry";
import { assertOrdinaryAdmission } from "./ordinary-admission";
import { preparedRecoveryRefusal, SecurityFence, type PreparedRecovery } from "./security-fence";
import { UpgradeError } from "./upgrade-contract";

/** The database and its sidecars, as ownership validates and normalises them. */
const ownedFiles = (path: string) => [path, `${path}-wal`, `${path}-shm`, `${path}-journal`, `${path}.initializing`];
/**
 * The inspection-only refusal of an unfinished restore (a restore journal that is
 * not `verified`). Its message is the one this refusal always had; only the class
 * lets a caller recognise it.
 */
export class UnfinishedRestoreError extends Error {
  constructor() { super("Unfinished restore prevents offline inspection."); }
}

/** {@link OwnedSqliteDatabase.enableVerifiedWrites} found another file, or `verify` another database, after the reopen. */
export class ReopenedDatabaseChangedError extends Error {
  constructor() { super("The database reopened for writing is not the one inspected."); this.name = "ReopenedDatabaseChangedError"; }
}

/** Canonical parent aliases are supported; file symlinks and hardlinks are refused. */
export function acquireDatabaseOwnership(input: string, options?: { inspectOnly: true; inspect?: (canonicalPath: string) => void }): { path: string; lock: ControllerLock } {
  const absolute = resolve(input);
  const path = join(privateDirectory(dirname(absolute)), basename(absolute));
  const validate = (validateOnly = false) => {
    for (const file of ownedFiles(path)) privateFile(file, true, validateOnly);
  };
  validate(true);
  const lock = acquireControllerLock(`${path}.owner.lock`);
  try {
    if (options?.inspectOnly) {
      // Authoritative refusal under the canonical lock: never resume a restore.
      const restore = getOwnedRestoreStatus(path);
      if (restore && restore.state !== "verified") throw new UnfinishedRestoreError();
      options.inspect?.(path);
      validate(true);
    } else { recoverOwnedRestore(path); validate(); }
    return { path, lock };
  } catch (error) { lock.release(); throw error; }
}

/**
 * What this owner can say about how its database file came to be. `restored`
 * and `unconfirmed` both mean a snapshot may stand behind the current rows, so
 * nothing there may be read as left over from an ordinary crash. Raw replacement detection is supplied separately by the external security fence.
 */
export type DatabaseProvenance = "ordinary" | "restored" | "unconfirmed";
function databaseProvenance(path: string): DatabaseProvenance {
  try { return getOwnedRestoreStatus(path) ? "restored" : "ordinary"; } catch { return "unconfirmed"; }
}

/** Begins a read transaction and reads: until the connection closes, SQLite holds a shared lock on its file. */
function holdSharedLock(reader: Database.Database): void {
  reader.exec("BEGIN");
  reader.prepare("SELECT count(*) FROM sqlite_master").get();
}
/** Attempts at a reader whose file the pathname named before and after it read. */
const SHIELD_ATTEMPTS = 3;
/**
 * Closes a refused writable connection without writing any file. One that
 * executed nothing has opened no WAL or journal, and its close changes nothing.
 * One that has read may checkpoint its file on close unless a reader in this
 * process holds a shared lock on it; SQLite skips that checkpoint itself when
 * the file no longer sits at the pathname. So readers are opened on what the
 * pathname names now, until one opened and read while the pathname named the
 * same file throughout, and they stay open across the close. When no reader
 * can read what the pathname names, only the guard can hold this connection's
 * file, which it does whenever the identity check saw no swap.
 */
function closeUnverified(path: string, writable: Database.Database, executed: boolean): void {
  if (!executed) { writable.close(); return; }
  const shields: Database.Database[] = [];
  try {
    for (let attempt = 0; attempt < SHIELD_ATTEMPTS; attempt++) {
      try {
        const named = lstatSync(path);
        const shield = new Database(path, { readonly: true, fileMustExist: true });
        shields.push(shield);
        holdSharedLock(shield);
        const now = lstatSync(path);
        if (now.dev === named.dev && now.ino === named.ino) break;
      } catch { /* Nothing readable at the pathname now; try again within the bound. */ }
    }
    writable.close();
  } finally {
    for (const shield of shields) shield.close();
  }
}

/**
 * {@link inspectSchema} on the read-only connection of a live database. A
 * migration history this release does not recognise is the operator's to
 * resolve, so it is `upgrade_history_unrecognized` here; it names no state,
 * because none was read. Every other refusal stays as it is.
 */
function inspectLive(connection: Database.Database, ceiling: number | undefined): SchemaInspection {
  try { return inspectSchema(connection, ceiling); } catch (error) {
    throw error instanceof SchemaHistoryMismatchError ? new UpgradeError("upgrade_history_unrecognized", "none") : error;
  }
}

/** One connection and database lock, transferable from inspection to migration. */
export class OwnedSqliteDatabase {
  private connection: Database.Database;
  readonly inspection: SchemaInspection;
  private readonly ownership: ReturnType<typeof acquireDatabaseOwnership>;
  private closed = false;
  readonly provenance: DatabaseProvenance;
  private readonly inspectOnly: boolean;
  /**
   * True only when this owner was opened as an ordinary opening and the
   * database passed {@link assertOrdinaryAdmission} at {@link target}. The store
   * (`SqliteStateStore`) accepts no other owner.
   */
  readonly admitted: boolean;
  /** The schema target and recognition ceiling this owner was opened at. */
  readonly target: number;

  /**
   * `ceiling` (default `SUPPORTED_SCHEMA_VERSION`) is the highest schema version {@link inspectSchema} recognises.
   * A recorded migration it does not recognise is refused as `upgrade_history_unrecognized` ({@link inspectLive}).
   *
   * At the supported version every opening, ordinary or maintenance, refuses a
   * recognised database at an intermediate schema ({@link intermediateSource})
   * as `upgrade_intermediate_schema`, on the read-only connection, before its
   * rows are validated and before the fence, a prepared recovery, the admission
   * check or the caller reads it.
   *
   * `inspectOnly` takes ownership as offline inspection does: an unfinished
   * restore is refused ({@link UnfinishedRestoreError}) instead of recovered, and
   * no file mode is normalised. Such an owner never creates a database and
   * enables writes only through {@link enableVerifiedWrites}.
   *
   * `ordinary` marks application access (the store, the read-only remote
   * recovery inspection): the constructor then runs the admission check
   * ({@link assertOrdinaryAdmission}) at the ceiling, on the read-only
   * connection, after the schema was recognised and validated and before it
   * returns, so before anything can enable writes, migrate, attach the fence
   * or copy the database. A refusal closes the connection and releases the
   * lock. This is the only call of the check. Maintenance openings (fence
   * maintenance, the upgrade, backup creation) omit it.
   *
   * `recovery` (ordinary, non-inspection openings only; an inspection-only
   * owner given one is refused before any lock or file) names the caller's
   * controller lock. With it, and only while that lock (issued by
   * `acquireControllerLock` at another path) and this owner's database lock are
   * both held, the constructor first lets `SecurityFence.recoverPrepared`
   * durably confirm an ordinary prepared E1 that committed, at the current
   * schema, on the read-only connection, before the admission check (and so
   * before migration, the provider or workers). Without the locks nothing is
   * published and the admission check refuses the prepared witness as before.
   * When recovery refuses, nothing is published or admitted: the refusal's own
   * reason and first cause are what the opening throws, whatever the admission
   * check reads afterwards (`preparedRecoveryRefusal`), and an admission
   * refusal that is not the fence's keeps its own error. A failed publication
   * throws `security_fence_pending` (committed knowledge, first cause kept).
   */
  constructor(path: string, create = false, ceiling?: number, options?: { inspectOnly?: boolean; ordinary?: boolean; recovery?: { controllerLock: ControllerLock } }) {
    // Refuse an unsupported ceiling before any lock or file is touched.
    this.target = schemaTarget(ceiling);
    this.admitted = false;
    this.inspectOnly = options?.inspectOnly === true;
    if (this.inspectOnly && create) throw new Error("An inspection-only owner never creates a database.");
    // Inspection reads only: it never confirms a prepared witness, whatever lock it is given.
    if (this.inspectOnly && options?.recovery) throw new Error("An inspection-only owner never recovers a prepared witness.");
    this.ownership = this.inspectOnly ? acquireDatabaseOwnership(path, { inspectOnly: true }) : acquireDatabaseOwnership(path);
    this.provenance = databaseProvenance(this.ownership.path);
    let connection: Database.Database | undefined;
    try {
      const marker = `${this.ownership.path}.initializing`;
      if (create && !existsSync(this.ownership.path)) {
        if (existsSync(marker)) throw new Error("Interrupted database creation has no matching file; inspect it before retrying.");
        const fd = openSync(this.ownership.path, "wx", 0o600);
        try { fsyncSync(fd); } finally { closeSync(fd); }
        const stat = lstatSync(this.ownership.path);
        const markerFd = openSync(marker, "wx", 0o600);
        try {
          writeFileSync(markerFd, JSON.stringify({ format: 1, device: stat.dev, inode: stat.ino }));
          fsyncSync(markerFd);
        } finally { closeSync(markerFd); }
        syncDirectory(dirname(this.ownership.path));
      }
      let initializing = false;
      if (existsSync(marker)) {
        const record = JSON.parse(readFileSync(marker, "utf8"));
        const stat = lstatSync(this.ownership.path);
        if (record.format !== 1 || record.device !== stat.dev || record.inode !== stat.ino) throw new Error("Unrecognized database initialization marker; inspect it before retrying.");
        initializing = true;
      }
      connection = new Database(this.ownership.path, { readonly: true, fileMustExist: true });
      this.inspection = inspectLive(connection, ceiling);
      if (intermediateSource(this.inspection.version, this.target)) throw new UpgradeError("upgrade_intermediate_schema", "none", false, "upgrade_needed");
      if (this.inspection.fresh && !(create && initializing)) throw new Error("Unrecognized empty database without a verified initialization marker; startup stopped.");
      validateDatabase(connection, this.inspection.version);
      let recovery: PreparedRecovery = { outcome: "none" };
      if (options?.ordinary && options.recovery && !this.inspectOnly && !this.inspection.fresh) {
        const controller = options.recovery.controllerLock, owner = this.ownership.lock, ownerPath = `${this.ownership.path}.owner.lock`;
        // A refused or absent recovery publishes nothing.
        recovery = SecurityFence.recoverPrepared(this.ownership.path, connection, { version: this.inspection.version, target: this.target },
          () => heldControllerLock(controller, ownerPath) && heldControllerLock(owner));
      }
      if (options?.ordinary) {
        // The admission check keeps its order (a fence refusal before the upgrade's); a refused
        // recovery keeps its own reason and first cause and is never admitted.
        try { assertOrdinaryAdmission({ canonicalPath: this.ownership.path, database: connection, inspection: this.inspection }, this.target); }
        catch (error) { throw recovery.outcome === "refused" ? preparedRecoveryRefusal(recovery, error) : error; }
        if (recovery.outcome === "refused") throw preparedRecoveryRefusal(recovery);
        this.admitted = true;
      }
      this.connection = connection;
    } catch (error) {
      try { connection?.close(); } finally { this.ownership.lock.release(); }
      throw error;
    }
  }
  get database(): Database.Database { return this.connection; }
  get canonicalPath(): string { return this.ownership.path; }
  backupEstimateBytes(): number {
    return Number(this.connection.pragma("page_count", { simple: true })) * Number(this.connection.pragma("page_size", { simple: true }))
      + snapshotAttachments(this.connection).reduce((sum, entry) => sum + entry.size, 0);
  }
  backup(destination: string, options?: { progress: () => number }): Promise<void> { return this.connection.backup(destination, options).then(() => undefined); }
  schemaVersion(): number { return this.inspection.version; }
  enableWrites(): Database.Database {
    if (this.inspectOnly) throw new Error("An inspection-only owner enables writes only after verifying the reopened database.");
    this.connection.close();
    this.connection = new Database(this.ownership.path, { fileMustExist: true });
    return this.connection;
  }
  /**
   * The inspection-only owner's switch to writing, under the locks it holds.
   * Ordinary ownership recovered a restore and normalised modes before SQLite
   * opened; writing depends on both, so this first requires them without
   * recovering anything: no restore other than a verified one (whose journal
   * directories are synchronised again, which is all recovery does for a
   * verified journal) and private modes on the database and its sidecars,
   * normalised exactly as ordinary ownership does.
   *
   * Then it closes the inspected connection, opens the pathname again and runs
   * `verify` on the new connection before anything else uses it. The pathname
   * must name the same file before the guard opens and after the writable
   * connection opens. No refusal may write a file: a writable connection writes
   * on close only after it has executed something (it checkpoints a WAL and
   * deletes it, or has rolled back a hot journal on its first read), and not
   * while another connection in this process holds a shared lock on the same
   * file or once its file no longer sits at the pathname. So:
   *
   * - the guard, a read-only connection, holds an open read transaction (a
   *   shared lock in either journal mode) from before the writable open until
   *   the end;
   * - the writable connection executes nothing until the file identity
   *   matched, so a refusal of the identity closes it without effect, whatever
   *   file it opened;
   * - when `verify` refuses, the writable connection has read, and its file may
   *   differ from the guard's if the pathname was swapped and swapped back
   *   around the identity check; {@link closeUnverified} first opens readers on
   *   whatever file the pathname names now.
   *
   * The refused file may keep an empty WAL and a shared-memory file that the
   * opens created. Read-only connections never checkpoint or truncate a WAL.
   */
  enableVerifiedWrites(verify: (database: Database.Database) => void): Database.Database {
    if (!this.inspectOnly) throw new Error("Only an inspection-only owner verifies its reopened database.");
    const path = this.ownership.path;
    const restore = getOwnedRestoreStatus(path);
    if (restore && restore.state !== "verified") throw new UnfinishedRestoreError();
    if (restore) { syncDirectory(restoreRoot(path)); syncDirectory(dirname(restoreRoot(path))); }
    for (const file of ownedFiles(path)) privateFile(file, true);
    this.connection.close();
    const before = lstatSync(path);
    const guard = new Database(path, { readonly: true, fileMustExist: true });
    let writable: Database.Database | undefined, executed = false;
    try {
      holdSharedLock(guard);
      writable = new Database(path, { fileMustExist: true });
      const after = lstatSync(path);
      if (after.dev !== before.dev || after.ino !== before.ino) throw new ReopenedDatabaseChangedError();
      executed = true;
      verify(writable);
    } catch (error) {
      try { if (writable) closeUnverified(path, writable, executed); } finally { guard.close(); }
      throw error;
    }
    guard.close();
    this.connection = writable;
    return writable;
  }
  completeInitialization(): void {
    const marker = `${this.ownership.path}.initializing`;
    if (existsSync(marker)) {
      unlinkSync(marker);
      syncDirectory(dirname(this.ownership.path));
    }
  }
  /**
   * Releases ownership only after SQLite actually closed. A failed close leaves
   * the connection and owner lock in place so a later call can retry; no other
   * process (including a restore) may take over a database still open here.
   */
  close(): void {
    if (this.closed) return;
    if (this.connection.open) this.connection.close();
    if (this.connection.open) throw new Error("The database connection is still open; ownership is retained.");
    this.closed = true;
    this.ownership.lock.release();
  }
}
