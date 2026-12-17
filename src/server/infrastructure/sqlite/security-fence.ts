import { assertDurability } from "./database-validation";
import { hashFile, BACKUP_LIMITS } from "./backup-validation";
import { AuthenticationProviderError, parseStrictProviderJson } from "../../modules/authentication";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, opendirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type Database from "better-sqlite3";
import type { z } from "zod";
import { durableJson, privateDirectory, privateBoundedFileReader, readPrivateBoundedFile, syncDirectory, validateSensitivePath } from "../../private-storage";
import { envelope, hash, policySchema, upgradeSchema, type FenceRecord as Record } from "./security-fence-record";
import { getOwnedRestoreStatus } from "./restore-recovery";
import { FENCE_EPOCH_FUNCTION, FENCE_EPOCH_VERSION } from "./fence-epoch-migration";
import { statementControl, batchHasTransactionControl, type TransactionControl } from "./transaction-control";

export type SecurityUpgradeReceipt = z.infer<typeof upgradeSchema>;
export type SecurityFenceCode = "security_fence_owner_running" | "security_fence_establishment_required" | "security_fence_recovery_required" | "security_fence_pending" | "security_fence_preflight_changed"
  | "security_fence_backup_failed";
export class SecurityFenceError extends AuthenticationProviderError {
  constructor(code: SecurityFenceCode, committed?: true) {
    super(code, `${code}: Use protected offline auth fence inspect, then establish or resume with its current preflight. Preserve recovery evidence.`, committed);
    this.name = "SecurityFenceError";
  }
}
/**
 * Establishment refused because its pre-establishment backup failed, did not
 * validate or is not this run's copy of the source. The database and its WAL
 * are unchanged and nothing is pending (what ownership and a read-only open may
 * create or normalise happens as in every establish, and the backup function's
 * own output may remain). The database still needs establishment, which
 * `auth fence inspect` and startup report as
 * `security_fence_establishment_required`; this refusal has its own code,
 * `security_fence_backup_failed`, so the operator sees that the backup is the
 * cause. Only `establishSqliteSecurityFence` throws it.
 */
export class SecurityFenceBackupError extends SecurityFenceError {
  constructor() {
    super("security_fence_backup_failed");
    this.message = "security_fence_backup_failed: The pre-establishment backup failed; nothing was changed. Run protected offline auth fence inspect, then establish again with its current preflight.";
    this.name = "SecurityFenceBackupError";
  }
}
export const securityFenceRoot = (database: string) => `${database}.security`;
const witnessPath = (database: string) => join(securityFenceRoot(database), "witness.json");
const fileIdentity=(database:string)=>{const stat=lstatSync(database);return {device:stat.dev,inode:stat.ino};};
/** Changes outside owned SQLite execution are never attributed to SQLite's cache.
 * atime is deliberately excluded; reads and backups may update it. */
const imageStamp=(database:string)=>[database,`${database}-wal`].map(path=>{
  try{const stat=lstatSync(path,{bigint:true});return [stat.dev,stat.ino,stat.size,stat.mtimeNs,stat.ctimeNs,stat.mode,stat.uid,stat.nlink].join(":");}
  catch(error){if((error as NodeJS.ErrnoException).code==="ENOENT")return "missing";throw error;}
}).join("|");
const binding = (database: string) => hash(["worktree-control/security-fence/v1", database, witnessPath(database)]);
/** The witness binding of a canonical database path; it differs for every other database file. */
export const securityFenceBinding = (database: string): string => binding(database);
const restore = (database: string) => getOwnedRestoreStatus(database)?.operationId ?? null;
function checkpoint(database: Database.Database): { installation: string; epoch: string } {
  return database.prepare("SELECT installation,epoch FROM security_checkpoint WHERE singleton=1").get() as {installation:string;epoch:string};
}
function ownerIdentity(database: Database.Database): string | null {
  if (!database.prepare("SELECT 1 FROM sqlite_master WHERE name='remote_principals'").get()) return null;
  const rows=database.prepare("SELECT id FROM remote_principals WHERE kind='owner' ORDER BY id LIMIT 65").all() as Array<{id:string}>;
  if(rows.length>64) throw new SecurityFenceError("security_fence_recovery_required");
  return rows.length>1 ? hash(rows.map(row=>row.id)) : rows[0]?.id ?? null;
}
function policy(database: Database.Database): Record["policy"] {
  const row = database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").get() as {value_json:string};
  const { mode, generation } = JSON.parse(row.value_json);
  return policySchema.parse({ mode, generation });
}
function decode(database:string,bytes:Buffer):Record {
  const parsed = envelope.parse(parseStrictProviderJson(new TextDecoder("utf-8",{fatal:true}).decode(bytes),{maxDepth:8,maxFields:64}));
  if(hash(parsed.payload)!==parsed.sha256 || parsed.payload.binding!==binding(database)) throw new SecurityFenceError("security_fence_recovery_required");
  return parsed.payload;
}
function read(database: string): Record | null {
  if (!existsSync(securityFenceRoot(database))) return null;
  return decode(database,readPrivateBoundedFile(witnessPath(database),4096));
}

function publish(database: string, payload: Record): void {
  const root = securityFenceRoot(database);
  validateSensitivePath(witnessPath(database), [], true);
  privateDirectory(root);
  const directory=opendirSync(root);
  let removed=false;
  try {
    for(let count=0;;count++) {
      const entry=directory.readSync(); if(!entry)break;
      if(count>=32 || (entry.name!=="witness.json" && !/^\.journal-[0-9a-f-]{36}$/.test(entry.name))) throw new SecurityFenceError("security_fence_recovery_required");
      if(entry.name!=="witness.json") {
        // The sole database owner publishes synchronously: recognized private
        // temporaries cannot belong to a concurrent publication. Reap at most
        // one bounded batch; a retry progresses even after many crashed writes.
        const temporary=join(root,entry.name);
        readPrivateBoundedFile(temporary,4096,[],true);
        unlinkSync(temporary);removed=true;
      }
    }
  } finally { try { directory.closeSync(); } finally { if(removed)syncDirectory(root); } }
  // Existing material is validated, never chmod'ed into trust. Missing is allowed
  // here only after fresh creation or an explicit protected maintenance decision.
  if (existsSync(witnessPath(database))) readPrivateBoundedFile(witnessPath(database), 4096, [], true);
  durableJson(witnessPath(database), { payload, sha256: hash(payload) });
}

/** What one facade call runs, so the transaction owner can interpret what it observes. */
export type SqliteOperation =
  /** Compiles a statement and runs nothing. */
  | { kind: "prepare" }
  /** One prepared statement; its source names any transaction control it performs. */
  | { kind: "statement"; source: string }
  /** A batch (`exec`); a batch with transaction control is refused before it runs. */
  | { kind: "batch"; source: string }
  /** A pragma: never wrapped in a transaction, never a fenced effect. */
  | { kind: "pragma" }
  /** A cleanup rollback of the open transaction (a borrow left it open). */
  | { kind: "rollback" };
export type SqliteTransactionMode = "deferred" | "immediate" | "exclusive";

/** Synchronous boundary shared by every core statement, transaction and provider statement. */
export interface SqliteExecutionBoundary {
  assert(): void;
  /** `operation` is one facade call; omitted, `kind` is a statement without transaction control. */
  execute<T>(operation: () => T, readonly: boolean, kind?: SqliteOperation): T;
  /** A transaction function: an owned explicit transaction, or a savepoint inside the open one. */
  transaction<T>(mode: SqliteTransactionMode, body: () => T): T;
}

export type FenceTransactionReason = "unowned" | "autocommit" | "ended" | "committing" | "commit_failed" | "batch_control";
/**
 * A fenced execution refused before or instead of its effect, because it
 * would break the one-transaction protocol: a write outside an owned explicit
 * transaction, a statement after its transaction ended inside the same call,
 * an application statement while COMMIT runs or after it failed, or a batch
 * with transaction control. It carries no SQL, parameter or path.
 */
export class FenceTransactionError extends Error {
  constructor(readonly reason: FenceTransactionReason) {
    super(`The security fence refused SQLite execution outside its transaction protocol (${reason}).`);
    this.name = "FenceTransactionError";
  }
}

/** How an owned transaction ended, as its live owner observed it. */
type Outcome = "committed" | "rolled_back" | "ambiguous";
/**
 * The owner of one explicit SQLite transaction. `epoch` is its E1, chosen at
 * the transaction's first fenced effect; every fenced row of the transaction
 * writes it. `phase` is `committing` while COMMIT (or RELEASE) runs,
 * `commit_failed` after a COMMIT failed with the transaction still active
 * (only a rollback or a read may follow) and `ended` once the transaction is
 * gone, with the outcome the owner observed.
 */
interface TransactionOwner {
  epoch: string | null;
  phase: "open" | "committing" | "commit_failed" | "ended";
  outcome: Outcome | null;
}
const STATEMENT: SqliteOperation = { kind: "statement", source: "" };
const isThenable = (value: unknown): value is PromiseLike<unknown> => !!value && typeof (value as { then?: unknown }).then === "function";
const freshEpoch = (previous: string) => { let epoch: string; do { epoch = randomBytes(32).toString("hex"); } while (epoch === previous); return epoch; };
const controlOf = (kind: SqliteOperation): TransactionControl => kind.kind === "statement" ? statementControl(kind.source) : kind.kind === "rollback" ? "rollback" : null;
/** Whether the step-54 triggers (the transaction epoch) are in this database. Older ones call the legacy function. */
const hasEpochTriggers = (database: Database.Database) => Boolean(database.prepare(`SELECT 1 FROM schema_migrations WHERE version=${FENCE_EPOCH_VERSION}`).get());

/**
 * The maintenance and upgrade counterpart of the ordinary owner, for the
 * explicit offline schema transaction (which runs on the raw connection, after
 * this run's pending witness): one fresh E1 for the one transaction it is
 * armed for. Outside {@link SecurityFence.maintenanceTransaction}, outside an
 * explicit transaction or after it was used once, the epoch function refuses.
 */
class MaintenanceEpoch {
  #armed = false;
  #used = false;
  /** E0: the checkpoint the first fenced row of the transaction observed. */
  #base: string | null = null;
  #epoch: string | null = null;
  constructor(private readonly database: Database.Database, legacy: boolean) {
    database.function(FENCE_EPOCH_FUNCTION, (observed: unknown) => this.#next(observed));
    // A target below step 54 keeps the historical triggers, whose observer is a no-op here as before.
    if (legacy) database.function("worktree_security_pending", () => { this.#next(null); return 0; });
  }
  #next(observed: unknown): string {
    if (!this.#armed || !this.database.inTransaction) throw new FenceTransactionError("unowned");
    // The historical observer (below step 54) only announces; its value is unused.
    if (observed === null) return this.#epoch ??= randomBytes(32).toString("hex");
    if (typeof observed !== "string") throw new SecurityFenceError("security_fence_recovery_required");
    // The first fenced row observes E0 and chooses an E1 that differs from it;
    // every later row must observe E0 (before) or this E1 (after), nothing else.
    if (this.#base === null) { this.#base = observed; this.#epoch = freshEpoch(observed); }
    else if (observed !== this.#base && observed !== this.#epoch) throw new SecurityFenceError("security_fence_recovery_required");
    return this.#epoch!;
  }
  run<T>(transaction: () => T): T {
    if (this.#used || this.database.inTransaction) throw new FenceTransactionError("unowned");
    this.#used = this.#armed = true;
    try { return transaction(); }
    finally { this.#armed = false; }
  }
}
const maintenanceEpochs = new WeakMap<Database.Database, MaintenanceEpoch>();

export class SecurityFence implements SqliteExecutionBoundary {
  /** True while the current transaction has a published pending witness (its first fenced effect ran). */
  private pending = false;
  private failed = false;
  private readonly inode: { dev: number; ino: number };
  private readonly readCurrent:()=>Record;
  private images:string;
  /** The owner of the open transaction, from its BEGIN until the owner settles it. */
  #owner: TransactionOwner | null = null;
  /** Nesting of facade calls: only the outermost call (depth 0 on entry) settles an ended transaction. */
  #depth = 0;
  /** Step 54 or above: every fenced row writes the owner's E1. Below it the historical triggers write random epochs. */
  readonly #epochTriggers: boolean;
  readonly #sql: { begin: { readonly [mode in SqliteTransactionMode]: Database.Statement }; commit: Database.Statement; rollback: Database.Statement;
    savepoint: Database.Statement; release: Database.Statement; rollbackTo: Database.Statement };
  private constructor(private readonly path: string, private readonly database: Database.Database, private record: Record) {
    const {dev,ino} = lstatSync(path); this.inode = {dev,ino};
    this.images=imageStamp(path);
    const reader=privateBoundedFileReader(witnessPath(path),4096);
    this.readCurrent=()=>decode(path,reader());
    this.#sql = {
      begin: { deferred: database.prepare("BEGIN DEFERRED"), immediate: database.prepare("BEGIN IMMEDIATE"), exclusive: database.prepare("BEGIN EXCLUSIVE") },
      commit: database.prepare("COMMIT"), rollback: database.prepare("ROLLBACK"),
      savepoint: database.prepare("SAVEPOINT worktree_fence"), release: database.prepare("RELEASE worktree_fence"), rollbackTo: database.prepare("ROLLBACK TO worktree_fence"),
    };
    // Runs from fixed BEFORE triggers on this same connection, inside SQLite's
    // step: the callback performs no SQL (the connection is busy) and publishes
    // the pending witness before SQLite changes the first authority row.
    database.function(FENCE_EPOCH_FUNCTION, (observed: unknown) => this.#epochFor(observed, false));
    // A database below step 54 (only an explicit lower target) keeps the
    // historical triggers: they announce through the same owner and write
    // their own random epochs.
    this.#epochTriggers = hasEpochTriggers(database);
    if (!this.#epochTriggers) database.function("worktree_security_pending", () => { this.#epochFor(null, true); return 0; });
  }
  /** Called on the READONLY inspected database before enabling writes or migrating. */
  static inspect(path: string, database: Database.Database, fresh: boolean): void {
    let record: Record | null;
    try { record = read(path); } catch { throw new SecurityFenceError("security_fence_recovery_required"); }
    if (fresh && !record && !existsSync(securityFenceRoot(path)) && !restore(path)) return;
    if (!record) {
      const marked=Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE name='security_checkpoint'").get());
      throw new SecurityFenceError(marked || existsSync(securityFenceRoot(path)) || restore(path) ? "security_fence_recovery_required" : "security_fence_establishment_required");
    }
    try {
      const point = checkpoint(database);
      if (record.state !== "confirmed" || hash(record.file)!==hash(fileIdentity(path)) || record.installation !== point.installation || record.epoch !== point.epoch
        || record.restore !== restore(path) || hash(record.policy) !== hash(policy(database)) || record.owner !== ownerIdentity(database)) throw new Error();
    } catch { throw new SecurityFenceError("security_fence_recovery_required"); }
  }
  static attach(path: string, database: Database.Database, fresh: boolean): SecurityFence {
    if (fresh) {
      const record: Record = {format:1,binding:binding(path),...checkpoint(database),state:"confirmed",file:fileIdentity(path),policy:policy(database),owner:ownerIdentity(database),restore:restore(path),receipt:null,recoveredAt:null};
      try{publish(path, record);}catch{try{publish(path,{...record,state:"pending"});}catch{/* Preserve uncertainty. */}throw new SecurityFenceError("security_fence_pending");}
    }
    this.inspect(path, database, false);
    return new SecurityFence(path, database, read(path)!);
  }
  static preflight(path: string, database: Database.Database, version: number) {
    let trusted = false;
    try { this.inspect(path, database, false); trusted = true; } catch { /* Neutral status, never adoption. */ }
    // Streamed bounded hashes of the owned SQLite/WAL and witness bind the explicit operator decision.
    // This is finite protected maintenance, never a per-request whole-database hash.
    const files=[path,`${path}-wal`].map(file=>existsSync(file) ? hashFile(file,BACKUP_LIMITS.fileBytes) : null);
    let external="unreadable";
    try { external=existsSync(witnessPath(path)) ? createHash("sha256").update(readPrivateBoundedFile(witnessPath(path),4096)).digest("hex") : "missing"; } catch { /* Neutral unreadable state remains explicitly fenced. */ }
    const preflight=hash([binding(path),files,external]);
    const marker = Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE name='security_checkpoint'").get());
    return { code: trusted ? "security_fence_current" : marker || existsSync(securityFenceRoot(path)) || restore(path) ? "security_fence_recovery_required" : "security_fence_establishment_required",
      trusted, preflight, schemaVersion:version, establishmentAllowed: !marker && !existsSync(securityFenceRoot(path)) && !restore(path) };
  }
  static assertOwnerContinuity(path:string,database:Database.Database):string|null {
    let previous:Record|null;
    try {previous=read(path);} catch {return ownerIdentity(database);} // Explicit preflight is the OS operator's decision when the witness is lost.
    if(previous?.owner && previous.owner !== ownerIdentity(database)) throw new SecurityFenceError("security_fence_recovery_required");
    return ownerIdentity(database);
  }
  static beginMaintenance(path: string, receipt: string, recoveredAt: string | null, owner:string|null): void {
    publish(path,{format:1,binding:binding(path),installation:randomBytes(32).toString("hex"),epoch:randomBytes(32).toString("hex"),
      state:"pending",file:fileIdentity(path),policy:{mode:"token",generation:0},owner,restore:restore(path),receipt,recoveredAt});
  }
  /**
   * Registers the maintenance epoch adapter on the connection reopened for
   * writing, after this run's pending witness. `target` is the run's schema
   * target: below step 54 the historical triggers keep their no-op observer.
   * The adapter answers only inside {@link maintenanceTransaction}.
   */
  static registerMaintenanceObserver(path:string,database:Database.Database,receipt:string,target:number=FENCE_EPOCH_VERSION):void {
    const record=read(path);
    if(!record || record.state!=="pending" || record.receipt!==receipt)throw new SecurityFenceError("security_fence_recovery_required");
    maintenanceEpochs.set(database,new MaintenanceEpoch(database,target<FENCE_EPOCH_VERSION));
  }
  /**
   * Runs the one explicit schema transaction of a maintenance or upgrade run
   * (`initializeSchema`, with its acts) with one fresh E1. The adapter
   * registered by {@link registerMaintenanceObserver} or
   * {@link registerUpgradeObserver} is required and used once; nothing
   * falls back to an unowned write.
   */
  static maintenanceTransaction<T>(database:Database.Database,transaction:()=>T):T {
    const epoch=maintenanceEpochs.get(database);
    if(!epoch)throw new FenceTransactionError("unowned");
    maintenanceEpochs.delete(database);
    const result=epoch.run(transaction);
    if(database.inTransaction)throw new FenceTransactionError("ended");
    return result;
  }
  /** Only the protected offline maintenance composition calls this after migration/quarantine. */
  static maintenanceReceipt(path: string, database: Database.Database, receipt: string, phase: "pending" | "confirmed"): void {
    // A corrupt witness may be replaced only here by the explicit operator action;
    // private path/alias checks still apply, with no repair of ownership or mode.
    const payload: Record = {format:1,binding:binding(path),...checkpoint(database),state:phase,file:fileIdentity(path),policy:policy(database),owner:ownerIdentity(database),restore:restore(path),receipt,recoveredAt:read(path)?.recoveredAt ?? null};
    try { publish(path,payload); }
    catch(error) {
      if(phase==="confirmed")try{publish(path,{...payload,state:"pending"});}catch{/* Preserve uncertainty. */}
      throw error;
    }
  }
  /**
   * The explicit offline upgrade's pending witness, published before its schema
   * transaction. It is the current trusted record (the caller has verified it)
   * in format 2 with this run's upgrade receipt: `receipt` and `recoveredAt` of
   * an earlier establish or resume stay as they are. Pending alone fences the
   * database until {@link upgradeReceipt} confirms it.
   */
  static beginUpgrade(path: string, upgrade: SecurityUpgradeReceipt): void {
    const previous = read(path);
    if (!previous || previous.state !== "confirmed") throw new SecurityFenceError("security_fence_recovery_required");
    const parsed = upgradeSchema.parse(upgrade);
    // Field order is the schema's: the record hash is taken over this object.
    publish(path, { format: 2, binding: previous.binding, installation: previous.installation, epoch: previous.epoch, state: "pending", file: previous.file,
      policy: previous.policy, owner: previous.owner, restore: previous.restore, receipt: previous.receipt, recoveredAt: previous.recoveredAt,
      upgrade: { receipt: parsed.receipt, plan: parsed.plan, at: parsed.at } });
  }
  /**
   * Called on the connection reopened for writing, before anything else uses it.
   * The pending witness must be this run's, and the database must be the one it
   * was published for: the same file (device and inode), the same checkpoint
   * (installation and epoch: nothing has changed it since the trusted record
   * the pending witness copied), policy, owner and restore. Only then is the
   * observer registered. Nothing here writes.
   */
  static registerUpgradeObserver(path: string, database: Database.Database, receipt: string, target: number = FENCE_EPOCH_VERSION): void {
    try {
      const record = read(path);
      if (!record || record.state !== "pending" || record.format !== 2 || record.upgrade.receipt !== receipt) throw new Error();
      const point = checkpoint(database);
      if (hash(record.file) !== hash(fileIdentity(path)) || record.installation !== point.installation || record.epoch !== point.epoch
        || hash(record.policy) !== hash(policy(database)) || record.owner !== ownerIdentity(database) || record.restore !== restore(path)) throw new Error();
    } catch { throw new SecurityFenceError("security_fence_recovery_required"); }
    maintenanceEpochs.set(database, new MaintenanceEpoch(database, target < FENCE_EPOCH_VERSION));
  }
  /** The upgrade's counterpart of {@link maintenanceReceipt}: the witness of the
   * upgraded database, keeping the earlier recovery receipt and this run's upgrade.
   * It confirms only the database the pending witness was published for: the
   * epoch changes in the upgrade's transaction, the installation and the file
   * identity never do. */
  static upgradeReceipt(path: string, database: Database.Database, receipt: string, phase: "pending" | "confirmed"): void {
    const previous = read(path);
    if (!previous || previous.format !== 2 || previous.state !== "pending" || previous.upgrade.receipt !== receipt
      || previous.installation !== checkpoint(database).installation || hash(previous.file) !== hash(fileIdentity(path))) throw new SecurityFenceError("security_fence_recovery_required");
    const payload: Record = {format:2,binding:binding(path),...checkpoint(database),state:phase,file:fileIdentity(path),policy:policy(database),owner:ownerIdentity(database),restore:restore(path),
      receipt:previous.receipt,recoveredAt:previous.recoveredAt,upgrade:previous.upgrade};
    try { publish(path,payload); }
    catch(error) {
      if(phase==="confirmed")try{publish(path,{...payload,state:"pending"});}catch{/* Preserve uncertainty. */}
      throw error;
    }
  }
  /** Map only an acknowledged restore with an external quarantine receipt. SQL
   * recovery still passes through admission and the current fence on every batch. */
  sessionRecoveryProvenance(provenance:"ordinary"|"restored"|"unconfirmed"):"ordinary"|"restored"|"unconfirmed" {
    return provenance==="restored" && this.record.state==="confirmed" && this.record.receipt && this.record.restore ? "ordinary" : provenance;
  }
  assert(): void {
    if (this.failed) throw new SecurityFenceError("security_fence_pending");
    try {
      const stat = lstatSync(this.path), current = this.readCurrent();
      if (stat.dev !== this.inode.dev || stat.ino !== this.inode.ino || imageStamp(this.path)!==this.images || !current || hash(current) !== hash(this.record)
        || current.restore !== restore(this.path)) throw new Error();
      if (!this.pending) { const point=checkpoint(this.database); if(current.epoch!==point.epoch || current.installation!==point.installation)throw new Error();
        // Even this owned SELECT can spill dirty non-authority cache pages to WAL.
        this.images=imageStamp(this.path);
      }
    } catch { this.failed = true; throw new SecurityFenceError("security_fence_recovery_required"); }
  }
  /**
   * One facade call. The outermost call (no other call running) is the
   * write boundary: it is admitted by `assert`, and a write that no
   * transaction holds yet gets its own explicit transaction, which this call
   * owns and commits. A statement inside an open transaction joins its owner,
   * and a provider's BEGIN opens an owner for its later statements. Only the
   * outermost call settles a transaction that ended: it confirms a committed
   * E1, proves a rollback before confirming E0, and latches an outcome it
   * cannot prove. A nested call (inside a transaction function) never settles
   * one, and nothing writes once its transaction ended inside the outer call.
   */
  execute<T>(operation: () => T, readonly: boolean, kind: SqliteOperation = STATEMENT): T {
    if (this.#depth > 0) return this.#nested(operation, readonly, kind);
    this.#enter();
    if (kind.kind === "batch" && batchHasTransactionControl(kind.source)) throw new FenceTransactionError("batch_control");
    const control = controlOf(kind), owner = this.#owner;
    // After a failed COMMIT that left the transaction active, only a rollback or a read may run.
    if (owner?.phase === "commit_failed" && control !== "rollback" && !(readonly && control === null)) throw new FenceTransactionError("commit_failed");
    if (!readonly) { assertDurability(this.database); this.images = imageStamp(this.path); }
    if (!owner && !readonly && kind.kind !== "pragma" && control === null) return this.#settled(() => this.#own("immediate", operation));
    return this.#settled(() => this.#observe(operation, control));
  }
  /** A transaction function: the outermost one owns an explicit transaction; inside an open one it is a savepoint. */
  transaction<T>(mode: SqliteTransactionMode, body: () => T): T {
    if (this.#depth > 0) {
      if (!this.database.inTransaction) throw new FenceTransactionError(this.#owner ? "ended" : "autocommit");
      return this.#nested(() => this.#savepoint(body), true, STATEMENT);
    }
    this.#enter();
    const owner = this.#owner;
    if (owner?.phase === "commit_failed") throw new FenceTransactionError("commit_failed");
    if (owner) return this.#settled(() => this.#observe(() => this.#savepoint(body), null));
    assertDurability(this.database); this.images = imageStamp(this.path);
    return this.#settled(() => this.#own(mode, body));
  }
  /** Admission of an outermost call: the external checks, and no transaction outside an owner. */
  #enter(): void {
    this.assert();
    const owner = this.#owner;
    if (owner && !this.database.inTransaction) {
      // Only raw use of the connection ends a transaction unobserved.
      if (owner.phase !== "ended") { owner.phase = "ended"; owner.outcome = "ambiguous"; }
      this.#finish();
    }
    if (!this.#owner && this.database.inTransaction) { this.failed = true; throw new FenceTransactionError("unowned"); }
  }
  #settled<T>(operation: () => T): T {
    try { return operation(); }
    finally {
      // Only a completed owned execution may account for SQLite's own writes,
      // WAL creation/checkpointing or rollback. Outside changes are refused by
      // assert BEFORE the next admitted effect, even if SQLite cached its epoch.
      if(!this.failed)try{this.images=imageStamp(this.path);}catch{this.failed=true;throw new SecurityFenceError("security_fence_pending");}
    }
  }
  /** The outermost call's own explicit transaction around `body`: BEGIN, the body, COMMIT, then settlement. */
  #own<T>(mode: SqliteTransactionMode, body: () => T): T {
    this.#depth = 1;
    try {
      this.#sql.begin[mode].run();
      const owner: TransactionOwner = this.#owner = { epoch: null, phase: "open", outcome: null };
      let result: T;
      try {
        result = body();
        if (isThenable(result)) throw new TypeError("Transaction function cannot return a promise");
      } catch (error) {
        this.#abort(owner);
        throw error;
      }
      // The body caught a fatal fence failure (a refused or failed publication):
      // nothing of the transaction commits, and the latch stays.
      if (this.failed) { this.#abort(owner); throw new SecurityFenceError("security_fence_pending"); }
      // The body caught a failed nested COMMIT, or a statement of the body ended
      // the transaction: the call fails, and an active transaction is rolled back
      // (and proved) rather than committed or left open.
      if (owner.phase !== "open" || !this.database.inTransaction) {
        const reason = owner.phase === "commit_failed" ? "commit_failed" : "ended";
        this.#abort(owner);
        throw new FenceTransactionError(reason);
      }
      // Every application statement of the transaction has run; none may run
      // until it ends. S1-3 publishes the prepared witness here, immediately
      // before COMMIT.
      owner.phase = "committing";
      try { this.#sql.commit.run(); }
      catch (error) {
        // Still active: the owner may prove a rollback. Ended: COMMIT may or
        // may not have committed, so it proves neither.
        if (this.database.inTransaction) { owner.phase = "commit_failed"; this.#abort(owner); }
        else { owner.phase = "ended"; owner.outcome = "ambiguous"; }
        throw error;
      }
      owner.phase = "ended"; owner.outcome = "committed";
      return result;
    } finally {
      this.#depth = 0;
      this.#finish();
    }
  }
  /**
   * Ends an owned transaction after a failure with the owner's own ROLLBACK.
   * Only a ROLLBACK that returned and left no transaction is evidence (and
   * `#finish` still proves the base tuple). A transaction that already ended
   * without it, or a ROLLBACK that threw (even after the native rollback ran),
   * proves nothing: a failed rollback latches the fence and the call fails
   * with `security_fence_pending` instead of the error that led here.
   */
  #abort(owner: TransactionOwner): void {
    if (owner.phase === "ended") return;
    owner.phase = "ended"; owner.outcome = "ambiguous";
    if (!this.database.inTransaction) return;
    try { this.#sql.rollback.run(); } catch { this.failed = true; throw new SecurityFenceError("security_fence_pending"); }
    if (this.database.inTransaction) { this.failed = true; throw new SecurityFenceError("security_fence_pending"); }
    owner.outcome = "rolled_back";
  }
  #savepoint<T>(body: () => T): T {
    this.#sql.savepoint.run();
    let result: T;
    try {
      result = body();
      if (isThenable(result)) throw new TypeError("Transaction function cannot return a promise");
    } catch (error) {
      // A savepoint that cannot be undone leaves an unknown transaction: latch.
      if (this.database.inTransaction) try { this.#sql.rollbackTo.run(); this.#sql.release.run(); } catch { this.failed = true; throw new SecurityFenceError("security_fence_pending"); }
      throw error;
    }
    try { this.#sql.release.run(); } catch { this.failed = true; throw new SecurityFenceError("security_fence_pending"); }
    return result;
  }
  /** An outermost call inside the open transaction (or opening one): run it, interpret the transition, settle. */
  #observe<T>(operation: () => T, control: TransactionControl): T {
    const before = this.database.inTransaction;
    if (this.#owner && control === "commit") this.#owner.phase = "committing";
    let result!: T, failure: unknown, threw = false;
    this.#depth = 1;
    try { result = operation(); } catch (error) { threw = true; failure = error; }
    finally { this.#depth = 0; this.#transition(before, control, threw); }
    this.#finish();
    if (threw) throw failure;
    return result;
  }
  #nested<T>(operation: () => T, readonly: boolean, kind: SqliteOperation): T {
    // A latched fence (a failed publication or rollback the body caught) runs nothing more in this call.
    if (this.failed) throw new SecurityFenceError("security_fence_pending");
    if (kind.kind === "batch" && batchHasTransactionControl(kind.source)) throw new FenceTransactionError("batch_control");
    const control = controlOf(kind), before = this.database.inTransaction;
    // Inside one outer call nothing writes or opens a transaction once none is
    // open: a transaction that ended there never continues under its E1.
    if (!before && (control !== null || (!readonly && kind.kind !== "pragma"))) throw new FenceTransactionError(this.#owner ? "ended" : "autocommit");
    if (this.#owner?.phase === "committing" || this.#owner?.phase === "commit_failed") throw new FenceTransactionError(this.#owner.phase);
    this.#liveImage();
    if (this.#owner && control === "commit") this.#owner.phase = "committing";
    let threw = false;
    try { return operation(); }
    catch (error) { threw = true; throw error; }
    finally { this.#transition(before, control, threw); this.#restamp(); }
  }
  /**
   * Before a nested statement: the same file at the path, and no change of the
   * database or its WAL since the last owned execution accounted for it. Only
   * file metadata, no SQL. A mismatch or a failed read latches before the
   * statement runs, so the outer owner rolls back instead of committing.
   */
  #liveImage(): void {
    try {
      const stat = lstatSync(this.path);
      if (stat.dev !== this.inode.dev || stat.ino !== this.inode.ino || imageStamp(this.path) !== this.images) throw new Error();
    } catch { this.failed = true; throw new SecurityFenceError("security_fence_recovery_required"); }
  }
  /**
   * After a nested statement, whether or not it threw: account for SQLite's own
   * writes in the owned transaction (cache spills, savepoints), so the next
   * statement never mistakes them for an outside change. A stamp that cannot
   * be read latches; the error is `committed` only when that statement was a
   * COMMIT the owner observed.
   */
  #restamp(): void {
    if (this.failed) return;
    try { this.images = imageStamp(this.path); }
    catch {
      this.failed = true;
      const owner = this.#owner;
      throw new SecurityFenceError("security_fence_pending", owner?.phase === "ended" && owner.outcome === "committed" ? true : undefined);
    }
  }
  /** What the end of one statement shows about the owned transaction. */
  #transition(before: boolean, control: TransactionControl, threw: boolean): void {
    const after = this.database.inTransaction, owner = this.#owner;
    // A ROLLBACK of an open transaction that threw latches, whether or not the transaction ended.
    if (control === "rollback" && threw && before) this.failed = true;
    if (!before && after) {
      // A statement (a provider's BEGIN) opened the transaction that later calls join.
      if (!owner) this.#owner = { epoch: null, phase: "open", outcome: null };
      return;
    }
    if (!owner || owner.phase === "ended") return;
    if (before && !after) {
      owner.phase = "ended";
      owner.outcome = control === "commit" ? (threw ? "ambiguous" : "committed")
        // A failed rollback that still ended the transaction proves nothing.
        : control === "rollback" ? (threw ? "ambiguous" : "rolled_back")
        // No ROLLBACK by the owner: SQLite ended the transaction on a statement's
        // error (or an unrecognised statement ended it). The exception is not
        // evidence of a rollback.
        : "ambiguous";
      return;
    }
    if (owner.phase === "committing") owner.phase = threw ? "commit_failed" : "open";
  }
  /** Settles an ended transaction once: confirm a commit, prove a rollback, or latch an outcome it cannot prove. */
  #finish(): void {
    const owner = this.#owner;
    if (!owner || owner.phase !== "ended") return;
    this.#owner = null;
    // No fenced effect announced anything; a latched fence publishes nothing more.
    if (owner.epoch === null || this.failed) return;
    // The pending witness stays: neither a commit nor a rollback is inferred.
    if (owner.outcome !== "committed" && owner.outcome !== "rolled_back") { this.failed = true; throw new SecurityFenceError("security_fence_pending"); }
    this.confirm(this.#prove(owner.outcome, owner.epoch));
  }
  /**
   * The epoch function of the fixed triggers, inside SQLite's step: it
   * requires the outermost call's open owned transaction, performs no SQL,
   * and at the transaction's first fenced effect chooses a fresh E1 (never
   * E0) and publishes the pending witness before the row changes. Every
   * later fenced row of the transaction writes the same E1.
   */
  #epochFor(observed: unknown, legacy: boolean): string {
    if (this.failed) throw new SecurityFenceError("security_fence_pending");
    const owner = this.#owner;
    if (this.#depth === 0 || !owner || !this.database.inTransaction) throw new FenceTransactionError(owner ? "ended" : "unowned");
    if (owner.phase !== "open") throw new FenceTransactionError(owner.phase === "ended" ? "ended" : owner.phase);
    // The checkpoint inside the transaction is E0, or E1 after an earlier fenced row.
    if (!legacy && (typeof observed !== "string" || (observed !== this.record.epoch && observed !== owner.epoch))) {
      this.failed = true; throw new SecurityFenceError("security_fence_recovery_required");
    }
    if (owner.epoch === null) {
      // All ordinary execution was admitted and checked before reaching the
      // statement; verify external state again at the actual security row boundary.
      try {
        const stat=lstatSync(this.path),current=this.readCurrent();
        if(stat.dev!==this.inode.dev || stat.ino!==this.inode.ino || hash(current)!==hash(this.record)) throw new Error();
      } catch {
        this.failed=true;throw new SecurityFenceError("security_fence_recovery_required");
      }
      owner.epoch = freshEpoch(this.record.epoch);
      this.pending = true;
      this.record = { ...this.record, state:"pending" };
      try { publish(this.path,this.record); } catch { this.failed=true; throw new SecurityFenceError("security_fence_pending"); }
    }
    return owner.epoch;
  }
  /**
   * The live owner's proof of an ended transaction, from one observation of
   * the checkpoint: the confirmed record it allows, and whether the checkpoint
   * shows a commit. Every case needs the live binding unchanged: the witness
   * this fence published (the pending record, nothing else), the same file at
   * the path, the installation and the restore state. E0 (a proved rollback, or
   * a commit after savepoints undid every fenced effect) also needs the
   * trusted policy and owner. A changed checkpoint is accepted only after a
   * COMMIT the owner observed, as its E1 at step 54 (any new epoch from the
   * historical triggers below it), with the final policy and owner. Any read
   * error or mismatch latches and writes nothing: the pending witness, or
   * whatever replaced it, stays as it is.
   */
  #prove(outcome: "committed" | "rolled_back", epoch: string): { next: Record; committed: true | undefined } {
    let committed: true | undefined;
    try {
      const point = checkpoint(this.database);
      const base = point.epoch === this.record.epoch;
      if (!base) committed = true;
      const stat = lstatSync(this.path), current = this.readCurrent();
      if (!current || hash(current) !== hash(this.record) || this.record.state !== "pending" || stat.dev !== this.inode.dev || stat.ino !== this.inode.ino
        || hash(fileIdentity(this.path)) !== hash(this.record.file) || point.installation !== this.record.installation || restore(this.path) !== this.record.restore) throw new Error();
      const finalPolicy = policy(this.database), finalOwner = ownerIdentity(this.database);
      if (base ? hash(finalPolicy) !== hash(this.record.policy) || finalOwner !== this.record.owner
        : outcome !== "committed" || (this.#epochTriggers && point.epoch !== epoch)) throw new Error();
      assertDurability(this.database);
      return { next: { ...this.record, installation: point.installation, epoch: point.epoch, state: "confirmed", policy: finalPolicy, owner: finalOwner }, committed };
    } catch { this.failed = true; throw new SecurityFenceError("security_fence_pending", committed); }
  }
  /**
   * Publishes the confirmed witness the proof allowed. A publication that
   * failed, even after its rename became visible, is replaced by the pending
   * record again so that a later clean process never accepts this attempt.
   */
  private confirm({ next, committed }: { next: Record; committed: true | undefined }): void {
    try { publish(this.path, next); }
    catch {
      this.failed = true;
      try { publish(this.path, { ...this.record, state: "pending" }); } catch { /* Keep original uncertainty; never announce success. */ }
      throw new SecurityFenceError("security_fence_pending", committed);
    }
    this.record = next; this.pending = false;
  }
}

/** Additional floor for restored encrypted vault grants and scheduled work.
 * Does not replace the independent signed proof or the restore-request journal. */
export function securityRecoveryBoundary(database: string): { receipt:string;createdAt:string;restore:string|null } | null {
  if(!existsSync(dirname(resolve(database))))return null;
  database=join(realpathSync(dirname(resolve(database))),basename(database));
  if (!existsSync(securityFenceRoot(database))) return null;
  let record: Record | null;
  try { record=read(database); } catch { throw new SecurityFenceError("security_fence_recovery_required"); }
  if (!record || record.state!=="confirmed") throw new SecurityFenceError("security_fence_recovery_required");
  return record.receipt && record.recoveredAt ? {receipt:record.receipt,createdAt:record.recoveredAt,restore:record.restore} : null;
}
