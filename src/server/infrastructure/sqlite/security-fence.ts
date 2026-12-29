import { assertDurability, OwnerContinuityInvariantError } from "./database-validation";
import { hashFile, BACKUP_LIMITS } from "./backup-validation";
import { AuthenticationProviderError, parseStrictProviderJson } from "../../modules/authentication";
import { createHash, randomBytes } from "node:crypto";
import { existsSync, lstatSync, opendirSync, realpathSync, unlinkSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type Database from "better-sqlite3";
import type { z } from "zod";
import { durableJson, privateDirectory, privateBoundedFileReader, readPrivateBoundedFile, syncDirectory, validateSensitivePath } from "../../private-storage";
import { announcementSchema, confirmedFromPrepared, envelope, hash, policySchema, preparationSchema, preparedDigest, upgradeSchema, witnessEnvelope, witnessPayloadSchema,
  type FenceRecord as Record, type OrdinaryPreparation, type WitnessPayload } from "./security-fence-record";
import { getOwnedRestoreStatus, observeOwnedRestoreJournal } from "./restore-recovery";
import { FENCE_EPOCH_FUNCTION, FENCE_EPOCH_VERSION } from "./fence-epoch-migration";
import { statementControl, batchHasTransactionControl, savepointStatement, type SavepointStatement, type TransactionControl } from "./transaction-control";
import { fenceFault, maintenanceCategory, ownData, type FenceCommitKnowledge, type FenceFailurePhase, type FenceFailureReason, type FenceFault, type MaintenanceCategory, type MaintenanceStage,
  type SecurityFenceCode } from "./fence-diagnostics";
import { classifyFenceWitness, type FenceObservation, type FenceRefusal } from "./security-fence-classification";
import { readUpgradeMarker } from "./upgrade-state";
import { observeRestoreHandoff } from "./restore-handoff-observation";
import { OWNER_CONTINUITY_VERSION, OwnerContinuityError, ownerContinuityFailure, readOwnerIdentity, type OwnerContinuityReason } from "./owner-continuity-migration";
import { OWNER_CONTINUITY_OPENING_GUIDANCE } from "./upgrade-contract";
import { claimScratchDatabase, type RehearsalReport } from "./maintenance-scratch";
import type { MaintenanceBackupCategory } from "../../maintenance-backup-failure";

export type SecurityUpgradeReceipt = z.infer<typeof upgradeSchema>;
export type { FenceCommitKnowledge, FenceFailurePhase, FenceFailureReason, SecurityFenceCode } from "./fence-diagnostics";
/**
 * Internal diagnostics of a fence failure: bounded enumerations only, never
 * SQL, parameters, paths, row payloads or credential values. No public answer
 * contains it. A public answer offers a retry only when neither `committed`
 * nor `commit` says that the work committed or may have (`databaseFailure`).
 * `republished` reports whether the attempt to put the previous witness back
 * after a failed confirmation succeeded; the first failure stays the `cause`.
 */
export interface FenceDiagnostic {
  readonly phase: FenceFailurePhase;
  readonly reason: FenceFailureReason;
  readonly commit: FenceCommitKnowledge;
  readonly republished?: boolean;
}
/**
 * What an observer of a live fence is told: once when it latches and once when
 * it regained by itself. Bounded categories and times only. `regained` repeats
 * the latch, whose own message may have found no space either. The fields of
 * {@link FenceFault} describe the first failure that latched, also when the
 * call that met it then failed with another error.
 */
export interface FenceLatch extends FenceFault {
  /** Whether a lack of space caused it, so that the fence may regain by itself. */
  readonly outOfSpace: boolean;
  /** When it was first seen latched, as an ISO instant. */
  readonly since: string;
}
export type FenceObserver = (state: "latched" | "regained", latch: FenceLatch) => void;
export class SecurityFenceError extends AuthenticationProviderError {
  /** Bounded internal diagnostics; absent on refusals that predate them. */
  readonly diagnostic?: FenceDiagnostic;
  /** Set by {@link maintenanceFailure} only: what the maintenance run was doing, and what it could prove about its own transaction. */
  readonly maintenanceCategory?: MaintenanceCategory;
  readonly maintenanceCommit?: FenceCommitKnowledge;
  constructor(code: SecurityFenceCode, committed?: true, diagnostic?: FenceDiagnostic, cause?: unknown) {
    super(code, code === "security_fence_operator_collision"
      ? `${code}: A principal already holds the reserved operator ID; establish and resume refuse it until a reviewed migration resolves it. Preserve recovery evidence.`
      : `${code}: Use protected offline auth fence inspect, then establish or resume with its current preflight. Preserve recovery evidence.`, committed);
    this.name = "SecurityFenceError";
    if (diagnostic) this.diagnostic = Object.freeze({ ...diagnostic });
    // The first internal failure, kept for operators and tests; never serialised.
    if (cause !== undefined) Object.defineProperty(this, "cause", { value: cause, enumerable: false, writable: true, configurable: true });
  }
}
/**
 * A publication that only a full disk prevented (`FenceLatch.outOfSpace`). It has the code of every unconfirmed
 * publication and changes no decision; only its advice differs, because an owner that is still alive regains by
 * itself, and a resume would revoke credentials for nothing.
 */
export class SecurityFenceSpaceError extends SecurityFenceError {
  /** Lets a caller that knows only the code keep this message. */
  readonly waitsForSpace = true;
  constructor(committed?: true, diagnostic?: FenceDiagnostic, cause?: unknown) {
    super("security_fence_pending", committed, diagnostic, cause);
    this.message = "security_fence_pending: The disk that holds the controller's data is full. Free some space. A running controller then continues by itself; "
      + "otherwise start it, or run the command, again. Do not establish or resume the security fence because of a full disk.";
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
 * cause. `backupCategory` is the bounded kind of that cause and safe to show;
 * the first failure stays the `cause`. Only `establishSqliteSecurityFence`
 * throws it.
 */
export class SecurityFenceBackupError extends SecurityFenceError {
  constructor(readonly backupCategory?: MaintenanceBackupCategory, cause?: unknown) {
    super("security_fence_backup_failed", undefined, undefined, cause);
    this.message = "security_fence_backup_failed: The pre-establishment backup failed; nothing was changed. Run protected offline auth fence inspect, then establish again with its current preflight.";
    this.name = "SecurityFenceBackupError";
  }
}
/**
 * Establishment refused because its rehearsal on a private copy of the bound
 * backup stopped (see `maintenance-rehearsal.ts`), before the last preflight
 * and the pending witness. The database, its WAL and the backup are unchanged
 * and nothing is pending, as after {@link SecurityFenceBackupError}.
 * `rehearsal` is bounded and safe to show; the first failure stays the
 * `cause`. Only `establishSqliteSecurityFence` throws it.
 */
export class SecurityFenceRehearsalError extends SecurityFenceError {
  constructor(readonly rehearsal: RehearsalReport, cause: unknown) {
    super("security_fence_rehearsal_failed", undefined, undefined, cause);
    this.message = "security_fence_rehearsal_failed: The establishment stopped at its rehearsal on a private copy of the backup; nothing was changed and the backup was kept. Run protected offline auth fence inspect, then establish again with its current preflight.";
    this.name = "SecurityFenceRehearsalError";
  }
}
/**
 * The public guidance of an owner continuity refusal (see
 * {@link SecurityFenceOwnerContinuityError}): fixed text, no stored value. It
 * says only that the requested establishment or resume was refused before a
 * backup, witness or write of its own: the maintenance's ordinary ownership
 * opened the database first and may already have completed an interrupted
 * restore or adjusted file modes.
 */
export const OWNER_CONTINUITY_GUIDANCE = "The owner identity the security fence binds cannot be read exactly from the database; establish and resume refuse it. "
  + "The requested establish or resume was refused before any backup, witness or write of its own. Keep the database, its witness and backups; "
  + "resolve the owner continuity failure through a reviewed migration before establishing or resuming. auth fence inspect names its bounded category.";
/**
 * From target 57 (step 57's versioned owner reader), `auth fence establish`
 * or `resume` refused because that reader refuses the database
 * (`OwnerContinuityError`): no establishment or resume can bind an owner
 * identity to it, so inspecting and running them again changes nothing. The
 * public code stays `security_fence_recovery_required`; `ownerContinuity` is
 * the reader's bounded category, and the first failure stays the `cause`.
 * It is thrown after the preflight comparison, the handoff check and the
 * reserved-operator refusal, before any backup, witness or write. Below
 * target 57 the same failure keeps the plain refusal.
 */
export class SecurityFenceOwnerContinuityError extends SecurityFenceError {
  constructor(readonly ownerContinuity: OwnerContinuityReason, cause: unknown) {
    super("security_fence_recovery_required", undefined, undefined, cause);
    this.message = `security_fence_recovery_required: ${OWNER_CONTINUITY_GUIDANCE}`;
    this.name = "SecurityFenceOwnerContinuityError";
  }
}
/**
 * From target 57, `auth fence inspect`, `establish` or `resume` refused
 * because the maintenance's own opening of the database threw step 57's typed
 * `owner continuity` or `owner session` invariant
 * (`OwnerContinuityInvariantError`), before any status, backup, witness or
 * write of the requested action; its ordinary ownership may already have
 * completed an interrupted restore or adjusted file modes. The public code stays `security_fence_pending`, with
 * {@link OWNER_CONTINUITY_OPENING_GUIDANCE} in place of the generic text that
 * sends the operator to `auth fence inspect`, which opens the database the
 * same way. The invariant stays the `cause`. Nothing else throws it.
 */
export class SecurityFenceOwnerContinuityOpeningError extends SecurityFenceError {
  constructor(cause: Error) {
    super("security_fence_pending", undefined, undefined, cause);
    this.message = `security_fence_pending: ${OWNER_CONTINUITY_OPENING_GUIDANCE}`;
    this.name = "SecurityFenceOwnerContinuityOpeningError";
  }
}
/**
 * The error the fence maintenance throws when its own opening of the database
 * failed with `error`: from target 57, step 57's typed `owner continuity` or
 * `owner session` invariant becomes {@link SecurityFenceOwnerContinuityOpeningError}; any
 * other error, and any error below 57, is returned unchanged. Only the
 * maintenance's opening calls it, so no later failure is classified here.
 */
export function ownerContinuityOpeningFailure(error: unknown, target: number): unknown {
  return target >= OWNER_CONTINUITY_VERSION && error instanceof OwnerContinuityInvariantError ? new SecurityFenceOwnerContinuityOpeningError(error) : error;
}
/**
 * The shared, bounded owner continuity classification of the explicit offline
 * commands (`upgrade inspect` and `apply`, `auth fence inspect`): from target
 * 57, the category of the versioned owner reader's own refusal
 * (`ownerContinuityFailure`), otherwise null. Below 57 it is always null, so
 * those targets keep their earlier next steps. Read-only and bounded.
 */
export function ownerContinuityRefusal(database: Database.Database, target: number): OwnerContinuityReason | null {
  return target >= OWNER_CONTINUITY_VERSION ? ownerContinuityFailure(database) : null;
}
/** `value` as a fence refusal, or null; never throws, since what a caller threw may be anything. */
const asFenceError = (value: unknown): SecurityFenceError | null => { try { return value instanceof SecurityFenceError ? value : null; } catch { return null; } };
/** What led to `error`: the cause of a fence refusal, which may have none, or the failure itself. */
const causeOf = (error: unknown): unknown => { const refusal = asFenceError(error); return refusal ? ownData(refusal, "cause") : error; };
/**
 * The error an establish or resume ends with after `error`. A fence refusal
 * stays the same object, so its class, message, diagnostic and first cause
 * survive; any other failure becomes `security_fence_pending` with that
 * failure as its cause. `commit` is what the run could prove about its own
 * transaction: only `committed` sets the public `committed`, which is never
 * taken back. `stage` is absent for a failure before the run's own pending
 * witness, which then has no category.
 */
export function maintenanceFailure(error: unknown, stage: MaintenanceStage | undefined, commit: FenceCommitKnowledge): SecurityFenceError {
  const failure = error instanceof SecurityFenceError ? error : new SecurityFenceError("security_fence_pending", undefined, undefined, error);
  const set = (key: "committed" | "maintenanceCategory" | "maintenanceCommit", value: unknown) => { Object.defineProperty(failure, key, { value, enumerable: true, writable: true, configurable: true }); };
  if (commit === "committed") set("committed", true);
  if (stage) { set("maintenanceCategory", maintenanceCategory(stage, causeOf(failure))); set("maintenanceCommit", failure.committed ? "committed" : commit); }
  return failure;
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
/**
 * The owner identity of every witness tuple (null, one ID, or the digest of up
 * to 64 IDs), through the versioned reader of `owner-continuity-migration.ts`:
 * the owner rows below step 57 and while they await the explicit upgrade, the
 * immutable continuity record once they are converted. Both give the same
 * value across the converting COMMIT. A record that does not match the
 * database, or more than 64 owners, needs recovery: nothing is inferred.
 */
function ownerIdentity(database: Database.Database): string | null {
  try { return readOwnerIdentity(database); } catch (error) {
    if (error instanceof OwnerContinuityError) throw new SecurityFenceError("security_fence_recovery_required", undefined, undefined, error);
    throw error;
  }
}
function policy(database: Database.Database): Record["policy"] {
  const row = database.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").get() as {value_json:string};
  const { mode, generation } = JSON.parse(row.value_json);
  return policySchema.parse({ mode, generation });
}
const strictJson = (bytes: Buffer) => parseStrictProviderJson(new TextDecoder("utf-8",{fatal:true}).decode(bytes),{maxDepth:8,maxFields:64});
/** The historical reader: a confirmed or pending format 1 or 2 record. Format 3 is refused here. */
function decode(database:string,bytes:Buffer):Record {
  const parsed = envelope.parse(strictJson(bytes));
  if(hash(parsed.payload)!==parsed.sha256 || parsed.payload.binding!==binding(database)) throw new SecurityFenceError("security_fence_recovery_required");
  return parsed.payload;
}
/** Every payload this build writes, including an ordinary announcement or preparation, bound to this database. */
function decodeWitness(database:string,bytes:Buffer):WitnessPayload {
  const parsed = witnessEnvelope.parse(strictJson(bytes));
  const bound = parsed.payload.format === 3 ? parsed.payload.base.binding : parsed.payload.binding;
  if(hash(parsed.payload)!==parsed.sha256 || bound!==binding(database)) throw new SecurityFenceError("security_fence_recovery_required");
  return parsed.payload;
}
function read(database: string): Record | null {
  if (!existsSync(securityFenceRoot(database))) return null;
  return decode(database,readPrivateBoundedFile(witnessPath(database),4096));
}
function readWitness(database: string): WitnessPayload | null {
  if (!existsSync(securityFenceRoot(database))) return null;
  return decodeWitness(database,readPrivateBoundedFile(witnessPath(database),4096));
}

/** Publishes `payload` durably in its schema's canonical field order, which the checksum covers, and returns that canonical payload. */
function publish<T extends WitnessPayload>(database: string, payload: T): T {
  const canonical = witnessPayloadSchema.parse(payload) as T;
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
  durableJson(witnessPath(database), { payload: canonical, sha256: hash(canonical) });
  return canonical;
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

export type FenceTransactionReason = "unowned" | "autocommit" | "ended" | "committing" | "commit_failed" | "batch_control" | "savepoint";
/**
 * A fenced execution refused before or instead of its effect, because it
 * would break the one-transaction protocol: a write outside an owned explicit
 * transaction, a statement after its transaction ended inside the same call,
 * an application statement while COMMIT runs or after it failed, a batch
 * with transaction control, or a savepoint statement whose name the owner
 * needs but cannot read (`savepoint`). It carries no SQL, parameter or path.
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
 *
 * `prepared` is the prepared witness published immediately before the
 * outer COMMIT (null before it, and when savepoints undid every fenced
 * effect). `savepoints` is the stack of savepoint names of a transaction a
 * `SAVEPOINT` statement opened, whose RELEASE of the first name commits it;
 * it is null for a transaction BEGIN opened, which RELEASE never ends.
 * `cause` keeps the failure that left the outcome unknown.
 */
interface TransactionOwner {
  epoch: string | null;
  phase: "open" | "committing" | "commit_failed" | "ended";
  outcome: Outcome | null;
  prepared: OrdinaryPreparation | null;
  savepoints: string[] | null;
  cause?: unknown;
}
const newOwner = (savepoints: string[] | null = null): TransactionOwner => ({ epoch: null, phase: "open", outcome: null, prepared: null, savepoints });
const STATEMENT: SqliteOperation = { kind: "statement", source: "" };
/** The two ways a storage without space reports itself: the file system's and SQLite's. */
const outOfSpace = (error: unknown, code: "ENOSPC" | "SQLITE_FULL"): boolean => (error as { code?: unknown } | null | undefined)?.code === code;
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

/** The witness phase an operator sees, from the bytes alone. */
export type WitnessPhase = "missing" | "oversized" | "unsafe" | "malformed" | "confirmed" | "pending" | "announced" | "prepared";
/**
 * Operator-only inspection of the witness against the database, as bounded
 * categories: its phase, the classification's refusal (null when it is
 * current or a prepared candidate) and the recovery it needs: `none` (current),
 * `automatic` (a prepared E1 that the next ordinary start under both ownership
 * locks confirms) or `explicit` (the protected offline recovery).
 */
export interface WitnessInspection {
  readonly phase: WitnessPhase;
  readonly reason: FenceRefusal | "unsafe" | null;
  readonly recovery: "none" | "automatic" | "explicit";
}
/**
 * What startup recovery did: nothing to recover, a refusal with its reason, or
 * a durable confirmation of the prepared E1. A refusal keeps the first failure
 * that led to it as `cause` when there was one (a read error); a mismatch has
 * none. `unsafe` and `oversized` are the witness file's own refusals, unless a
 * pending restore or upgrade outranks them (`restore_pending`,
 * `upgrade_pending`, with the read error still the cause).
 */
export type PreparedRecoveryRefusal = { readonly outcome: "refused"; readonly reason: FenceRefusal | "unsafe" | "schema" | "changed" | "unreadable"; readonly cause?: unknown };
export type PreparedRecovery = { readonly outcome: "none" } | { readonly outcome: "confirmed" } | PreparedRecoveryRefusal;
const refusedRecovery = (reason: PreparedRecoveryRefusal["reason"], cause?: unknown): PreparedRecoveryRefusal =>
  cause === undefined ? { outcome: "refused", reason } : { outcome: "refused", reason, cause };
/**
 * The ordinary opening's refusal after startup recovery refused: the refusal's
 * own reason and first cause survive the admission check's later reading, and
 * nothing is admitted, whatever that reading finds. An admission refusal that
 * is not the fence's (it admitted the witness) keeps its own error; the fence
 * refusal keeps its public code. Reasons that only recovery gives (`changed`,
 * `unreadable`, `schema`) carry the recovery phase; the witness's own
 * classification keeps the admission phase it always had.
 */
export function preparedRecoveryRefusal(refusal: PreparedRecoveryRefusal, admission?: unknown): unknown {
  if (admission !== undefined && !(admission instanceof SecurityFenceError)) return admission;
  const code = admission instanceof SecurityFenceError ? admission.code as SecurityFenceCode : "security_fence_recovery_required";
  const phase: FenceFailurePhase = refusal.reason === "changed" || refusal.reason === "unreadable" || refusal.reason === "schema" ? "recovery" : "admission";
  return new SecurityFenceError(code, undefined, { phase, reason: refusal.reason, commit: "none" }, refusal.cause ?? (admission as { cause?: unknown } | undefined)?.cause);
}

/**
 * The restore operations outside the witness: the whole restore journal and
 * the backups module's restore handoff. `journal` is the journal's status
 * (operation, state and actor); the digest covers every field of the valid
 * journal (`observeOwnedRestoreJournal`) and the handoff's exact bytes, so it
 * changes with any of them, not only with the status.
 */
function externalOperations(path: string) {
  const { status: journal, digest: journalDigest } = observeOwnedRestoreJournal(path), handoff = observeRestoreHandoff(path);
  return { journal, handoff, digest: hash([journalDigest, handoff.digest]) };
}
/**
 * A pending external operation, observed without the witness as
 * {@link observe} observes it: an unfinished restore (journal or handoff)
 * first, then a pending upgrade marker. It outranks a missing, oversized or
 * unsafe witness, as it outranks every witness the classifier reads. Null when
 * nothing is pending, and when the operations cannot be observed: the
 * witness's own refusal then stands.
 */
function pendingExternal(path: string, database: Database.Database, version: number): "restore_pending" | "upgrade_pending" | null {
  try {
    const { journal, handoff } = externalOperations(path);
    if ((journal && journal.state !== "verified") || handoff.pending) return "restore_pending";
    return readUpgradeMarker(database, version).marker === "pending" ? "upgrade_pending" : null;
  } catch { return null; }
}
/**
 * The facts of the database that classification compares, observed without
 * the witness. An unfinished restore journal and an unfinished restore handoff
 * (`requested`, `maintenance` or `executing`) are both a pending restore.
 */
function observe(path: string, database: Database.Database, version: number, external = externalOperations(path)): FenceObservation {
  const { journal, handoff } = external;
  const point = checkpoint(database);
  const { marker } = readUpgradeMarker(database, version);
  return {
    binding: binding(path), file: fileIdentity(path), installation: point.installation, epoch: point.epoch,
    policy: policy(database), owner: ownerIdentity(database), restore: journal?.operationId ?? null,
    pendingOperation: (journal && journal.state !== "verified") || handoff.pending ? "restore" : marker === "pending" ? "upgrade" : "none",
  };
}
/** The schema startup recovery confirms at: the target itself, at or above step 54 with its triggers, and a complete upgrade marker. */
function recoverableSchema(database: Database.Database, version: number, target: number): boolean {
  return version === target && target >= FENCE_EPOCH_VERSION && hasEpochTriggers(database) && readUpgradeMarker(database, version).marker === "complete";
}

export class SecurityFence implements SqliteExecutionBoundary {
  /** True from this owner's announcement (or historical pending witness) until its confirmation. */
  private pending = false;
  private failed = false;
  private readonly inode: { dev: number; ino: number };
  private readonly readCurrent:()=>WitnessPayload;
  private images:string;
  /** The trusted confirmed record: E0 of the next transaction. */
  #base: Record;
  /** What this fence last published (or the base): the announcement, the preparation, or a confirmed record. */
  #published: WitnessPayload;
  /** The owner of the open transaction, from its BEGIN until the owner settles it. */
  #owner: TransactionOwner | null = null;
  /** Nesting of facade calls: only the outermost call (depth 0 on entry) settles an ended transaction. */
  #depth = 0;
  /** The failure that latched a nested statement's stamp while its own failure propagated; the cause of the owner's later refusal. */
  #latch: unknown;
  /** The first failure that latched this fence, kept until it regains; what the observer is told describes it. */
  #first: unknown;
  /**
   * Whether the current outermost call observed its outer transaction's COMMIT
   * (or END, or outermost RELEASE) succeed. Reset when each outermost call
   * starts, so a later call never reports an earlier call's commit; a
   * rollback, an ambiguous end or a read never sets it.
   */
  #committed = false;
  /** Whether a lack of space is what latched this fence. */
  #spaceFault = false;
  /** The latch as last reported; null while the fence is open. */
  #reported: FenceLatch | null = null;
  #observer: FenceObserver | null = null;
  /**
   * After a lack of space, while the fence is latched: the record that the
   * ended transaction allows (E0, or the E1 of a proved COMMIT), and the
   * hashes of every witness this fence may have left at the path.
   */
  #settlement: { target: Record; visible: ReadonlySet<string> } | null = null;
  /** Payloads whose failed publication may still have become visible. */
  readonly #attempted = new Set<string>();
  /** The error a stamp fault after that commit latched with, which the owner reports if its body caught it. */
  #committedFault: SecurityFenceError | null = null;
  /** Step 54 or above: every fenced row writes the owner's E1. Below it the historical triggers write random epochs. */
  readonly #epochTriggers: boolean;
  readonly #sql: { begin: { readonly [mode in SqliteTransactionMode]: Database.Statement }; commit: Database.Statement; rollback: Database.Statement;
    savepoint: Database.Statement; release: Database.Statement; rollbackTo: Database.Statement };
  private constructor(private readonly path: string, private readonly database: Database.Database, record: Record) {
    const {dev,ino} = lstatSync(path); this.inode = {dev,ino};
    this.#base = record; this.#published = record;
    this.images=imageStamp(path);
    const reader=privateBoundedFileReader(witnessPath(path),4096);
    this.readCurrent=()=>decodeWitness(path,reader());
    this.#sql = {
      begin: { deferred: database.prepare("BEGIN DEFERRED"), immediate: database.prepare("BEGIN IMMEDIATE"), exclusive: database.prepare("BEGIN EXCLUSIVE") },
      commit: database.prepare("COMMIT"), rollback: database.prepare("ROLLBACK"),
      savepoint: database.prepare("SAVEPOINT worktree_fence"), release: database.prepare("RELEASE worktree_fence"), rollbackTo: database.prepare("ROLLBACK TO worktree_fence"),
    };
    // Runs from fixed BEFORE triggers on this same connection, inside SQLite's
    // step: the callback performs no SQL (the connection is busy) and publishes
    // the announcement before SQLite changes the first authority row.
    database.function(FENCE_EPOCH_FUNCTION, (observed: unknown) => this.#epochFor(observed, false));
    // A database below step 54 (only an explicit lower target) keeps the
    // historical triggers: they announce through the same owner and write
    // their own random epochs.
    this.#epochTriggers = hasEpochTriggers(database);
    if (!this.#epochTriggers) database.function("worktree_security_pending", () => { this.#epochFor(null, true); return 0; });
  }
  /**
   * Called on the READONLY inspected database before enabling writes or
   * migrating. Only a confirmed witness of exactly this database admits it.
   * A refusal carries the bounded classification of the witness as its
   * diagnostic; the public error is unchanged.
   */
  static inspect(path: string, database: Database.Database, fresh: boolean): void {
    const refuse = (code: "security_fence_recovery_required" | "security_fence_establishment_required", cause?: unknown) =>
      new SecurityFenceError(code, undefined, { phase: "admission", reason: admissionReason(path, database), commit: "none" }, cause);
    let record: Record | null;
    try { record = read(path); } catch (error) { throw refuse("security_fence_recovery_required", error); }
    if (fresh && !record && !existsSync(securityFenceRoot(path)) && !restore(path)) return;
    if (!record) {
      const marked=Boolean(database.prepare("SELECT 1 FROM sqlite_master WHERE name='security_checkpoint'").get());
      throw refuse(marked || existsSync(securityFenceRoot(path)) || restore(path) ? "security_fence_recovery_required" : "security_fence_establishment_required");
    }
    try {
      const point = checkpoint(database);
      if (record.state !== "confirmed" || hash(record.file)!==hash(fileIdentity(path)) || record.installation !== point.installation || record.epoch !== point.epoch
        || record.restore !== restore(path) || hash(record.policy) !== hash(policy(database)) || record.owner !== ownerIdentity(database)) throw new Error();
    } catch (error) { throw refuse("security_fence_recovery_required", error); }
  }
  /**
   * Operator-only, read-only inspection of the witness (`auth fence inspect`):
   * bounded categories, no value of any field, and nothing is published.
   * `automatic` needs what startup recovery needs besides the locks: an exact
   * prepared candidate (no pending restore journal, restore handoff or upgrade)
   * at `target` (default: `version`), at or above step 54 with its triggers
   * and a complete marker. Anything else is `explicit`. A pending restore or
   * upgrade is the reason even when the witness file is missing, oversized or
   * unsafe (whose phase it keeps), as the classifier ranks it above every witness.
   */
  static inspectWitness(path: string, database: Database.Database, version: number, target: number = version): WitnessInspection {
    const file = witnessPath(path);
    // A pending restore or upgrade outranks the witness file's own refusal; the phase stays the file's.
    const unread = (phase: "missing" | "oversized" | "unsafe"): WitnessInspection =>
      ({ phase, reason: pendingExternal(path, database, version) ?? phase, recovery: "explicit" });
    let bytes: Buffer;
    try {
      if (!existsSync(securityFenceRoot(path)) || !existsSync(file)) return unread("missing");
      if (lstatSync(file).size > 4096) return unread("oversized");
      bytes = readPrivateBoundedFile(file, 4096);
    } catch { return unread("unsafe"); }
    let phase: WitnessPhase;
    try { phase = decodeWitness(path, bytes).state; } catch { phase = "malformed"; }
    let observation: FenceObservation;
    try { observation = observe(path, database, version); } catch { return { phase, reason: "observation", recovery: "explicit" }; }
    const verdict = classifyFenceWitness(bytes, observation);
    if (verdict.kind === "current") return { phase, reason: null, recovery: "none" };
    if (verdict.kind === "prepared_candidate") {
      let recoverable = false;
      try { recoverable = recoverableSchema(database, version, target); } catch { /* Explicit, as any unreadable fact. */ }
      return { phase, reason: null, recovery: recoverable ? "automatic" : "explicit" };
    }
    return { phase, reason: verdict.reason, recovery: "explicit" };
  }
  /**
   * Startup recovery of an ordinary prepared E1 that committed. Only the
   * ordinary opening calls it, on its read-only connection, after the schema
   * was recognised and validated and before the admission check, so before
   * migration, the provider, workers or any write. `held` proves both
   * ownership locks (the caller's controller lock and the database owner
   * lock) and is asked again immediately before the write.
   *
   * Only an exact `prepared_candidate` of the classifier qualifies: the
   * database holds E1 with the prepared policy and owner, the same file,
   * binding, installation and restore state, no pending upgrade, restore
   * journal or restore handoff (`requested`, `maintenance` or `executing`), at
   * the supported target with a complete upgrade marker. The confirmed record
   * is exactly what the live owner would have published. Every observed fact
   * (the witness bytes, the database and WAL image, the file identity, the
   * whole restore journal and handoff, not only the operation ID, and both
   * locks) is checked again before the write, and the image and restore
   * operations once more after it. A failed publication tries to put the
   * prepared bytes back and keeps the first failure as its cause; a later
   * start repeats the same classification. An announcement, E0, a legacy
   * pending record or a confirmed record is left as it is (`none`) for the
   * admission check. A refusal names its reason and keeps the read error that
   * caused it, if any; the ordinary opening throws it as it is
   * ({@link preparedRecoveryRefusal}).
   */
  static recoverPrepared(path: string, database: Database.Database, schema: { version: number; target: number }, held: () => boolean): PreparedRecovery {
    if (!held()) return { outcome: "none" };
    const file = witnessPath(path);
    let bytes: Buffer;
    try {
      if (!existsSync(securityFenceRoot(path)) || !existsSync(file)) return { outcome: "none" };
      bytes = readPrivateBoundedFile(file, 4096);
    } catch (error) {
      // The read's own failure is the refusal, as inspection names it; a later reading cannot replace it.
      // A pending restore or upgrade outranks it as it outranks every witness; the read error stays the cause.
      let reason: "oversized" | "unsafe" = "unsafe";
      try { if (lstatSync(file).size > 4096) reason = "oversized"; } catch { /* Unsafe, as the read found it. */ }
      return refusedRecovery(pendingExternal(path, database, schema.version) ?? reason, error);
    }
    let payload: WitnessPayload | null = null, undecoded: unknown;
    try { payload = decodeWitness(path, bytes); } catch (error) { undecoded = error; }
    if (payload && (payload.format !== 3 || payload.state !== "prepared")) return { outcome: "none" };
    let images: string, observation: FenceObservation, external: ReturnType<typeof externalOperations>;
    try { images = imageStamp(path); external = externalOperations(path); observation = observe(path, database, schema.version, external); }
    catch (error) { return refusedRecovery("unreadable", error); }
    const verdict = classifyFenceWitness(bytes, observation);
    if (verdict.kind === "refused") return refusedRecovery(verdict.reason, undecoded);
    if (!payload) return refusedRecovery("malformed", undecoded);
    if (verdict.kind !== "prepared_candidate" || payload.format !== 3 || payload.state !== "prepared") return refusedRecovery("changed");
    let recoverable: boolean;
    try { recoverable = recoverableSchema(database, schema.version, schema.target); } catch (error) { return refusedRecovery("unreadable", error); }
    if (!recoverable) return refusedRecovery("schema");
    const confirmed = confirmedFromPrepared(payload);
    // Immediately before the write: nothing observed has changed (the witness
    // bytes, the database and WAL image, the file identity, the whole restore
    // journal and handoff) and both locks are still held. A read error is the
    // refusal's cause; a difference is `changed`.
    let unchanged: boolean;
    try {
      unchanged = held() && readPrivateBoundedFile(file, 4096).equals(bytes) && imageStamp(path) === images
        && hash(fileIdentity(path)) === hash(observation.file) && externalOperations(path).digest === external.digest;
    } catch (error) { return refusedRecovery("unreadable", error); }
    if (!unchanged) return refusedRecovery("changed");
    try { publish(path, confirmed); }
    catch (first) {
      let republished = true;
      try { publish(path, payload); } catch { republished = false; }
      const diagnostic = { phase: "recovery", reason: "publication", commit: "committed", republished } as const;
      throw outOfSpace(first, "ENOSPC") ? new SecurityFenceSpaceError(undefined, diagnostic, first) : new SecurityFenceError("security_fence_pending", undefined, diagnostic, first);
    }
    try {
      const current = readWitness(path);
      if (!current || hash(current) !== hash(confirmed) || imageStamp(path) !== images || externalOperations(path).digest !== external.digest) throw new Error();
    } catch (error) { throw new SecurityFenceError("security_fence_recovery_required", undefined, { phase: "recovery", reason: "changed", commit: "committed" }, error); }
    return { outcome: "confirmed" };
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
  /**
   * The owner a protected maintenance run keeps. An ordinary announcement or
   * preparation names the owner of its base and, once prepared, the final
   * owner of its transaction: the database holds one of the two.
   *
   * `target` is the maintenance's schema target (establish and resume pass
   * it). From 57, a refusal of the versioned owner reader itself is
   * {@link SecurityFenceOwnerContinuityError}; every other refusal, and every
   * refusal without a target or below 57, is as it was.
   */
  static assertOwnerContinuity(path:string,database:Database.Database,target?:number):string|null {
    const identity=():string|null => {
      try { return ownerIdentity(database); } catch (error) {
        const cause = error instanceof SecurityFenceError ? (error as { cause?: unknown }).cause : undefined;
        if (target !== undefined && target >= OWNER_CONTINUITY_VERSION && cause instanceof OwnerContinuityError) throw new SecurityFenceOwnerContinuityError(cause.reason, cause);
        throw error;
      }
    };
    let previous:WitnessPayload|null;
    try {previous=readWitness(path);} catch {return identity();} // Explicit preflight is the OS operator's decision when the witness is lost.
    const current=identity();
    const owners=!previous ? [] : previous.format===3 ? [previous.base.owner,...(previous.state==="prepared" ? [previous.owner] : [])] : [previous.owner];
    if(owners.some(owner=>owner!==null) && !owners.includes(current)) throw new SecurityFenceError("security_fence_recovery_required");
    return current;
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
   * registered by {@link registerMaintenanceObserver},
   * {@link registerUpgradeObserver} or {@link registerRehearsalObserver} is
   * required and used once; nothing falls back to an unowned write.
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
    } catch (error) { throw new SecurityFenceError("security_fence_recovery_required", undefined, undefined, error); }
    maintenanceEpochs.set(database, new MaintenanceEpoch(database, target < FENCE_EPOCH_VERSION));
  }
  /**
   * The rehearsal's counterpart of the two registrations above, which need this
   * run's pending witness. A rehearsal has none: it is accepted only for the
   * connection `withScratchDatabase` opened on the private copy it made itself
   * (`claimScratchDatabase`), once. It reads and writes no witness.
   */
  static registerRehearsalObserver(database: Database.Database, target: number): void {
    if (!claimScratchDatabase(database)) throw new FenceTransactionError("unowned");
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
    return provenance==="restored" && this.#base.state==="confirmed" && this.#base.receipt && this.#base.restore ? "ordinary" : provenance;
  }
  /** Names the one observer of this fence. A fence that latched before is reported at once. */
  observe(observer: FenceObserver): void {
    this.#observer = observer;
    if (this.#reported) this.#tell("latched", this.#reported);
  }
  /** An observer never changes what the fence does: whatever it throws is dropped. */
  #tell(state: "latched" | "regained", latch: FenceLatch): void {
    try { this.#observer?.(state, latch); } catch { /* Diagnostics never change the outcome. */ }
  }
  /** Runs one call of the boundary and then reports a changed latch, once per change. */
  #watched<T>(call: () => T): T {
    let failure: unknown;
    try { return call(); }
    catch (error) { failure = error; throw error; }
    finally { if (this.failed !== (this.#reported !== null) && this.#depth === 0) this.#report(failure); }
  }
  /** Keeps the first failure that latched and returns `error`, for the caller to throw. */
  #latching<E>(error: E): E { this.#first ??= error; return error; }
  #report(failure: unknown): void {
    const latch = this.#reported;
    if (latch) { this.#reported = null; this.#tell("regained", latch); return; }
    // The call's own failure is only a fallback: it latched the fence if it is a fence refusal, and may be unrelated otherwise.
    const first = this.#first ?? failure, refusal = asFenceError(first);
    this.#reported = Object.freeze({ ...fenceFault(refusal, refusal ? ownData(refusal, "cause") : this.#first), outOfSpace: this.#spaceFault, since: new Date().toISOString() });
    this.#tell("latched", this.#reported);
  }
  assert(): void { this.#watched(() => { this.#assert(); }); }
  #assert(): void {
    if (this.failed && !this.#regain()) throw this.#pendingError();
    try {
      const stat = lstatSync(this.path), current = this.readCurrent();
      if (stat.dev !== this.inode.dev || stat.ino !== this.inode.ino || imageStamp(this.path)!==this.images || !current || hash(current) !== hash(this.#published)
        || this.#base.restore !== restore(this.path)) throw new Error();
      if (!this.pending) { const point=checkpoint(this.database); if(this.#base.epoch!==point.epoch || this.#base.installation!==point.installation)throw new Error();
        // Even this owned SELECT can spill dirty non-authority cache pages to WAL.
        this.images=imageStamp(this.path);
      }
    } catch (error) { this.failed = true; throw this.#latching(new SecurityFenceError("security_fence_recovery_required", undefined, { phase: "admission", reason: "witness_changed", commit: "none" }, error)); }
  }
  /**
   * Ends the latch a lack of space caused, as soon as there is space again.
   * The owner of the failed transaction is still alive, holds the ownership
   * locks and saw it end, so it needs none of the evidence a later process
   * lacks. It confirms the target only while nothing outside it changed the
   * database, its WAL or the witness since, and only after a truncating
   * checkpoint: then no frame of a failed COMMIT is left for a later process
   * to read, and the tuple it observes is all there is. While space is still
   * missing, or a reader holds the WAL, it stays latched and the next
   * admission tries again; any other fault or mismatch latches for good.
   */
  #regain(): boolean {
    const settlement = this.#settlement;
    if (!settlement || this.#depth > 0 || this.#owner || this.database.inTransaction) return false;
    const { target, visible } = settlement, sameFile = () => { const stat = lstatSync(this.path); return stat.dev === this.inode.dev && stat.ino === this.inode.ino; };
    try {
      if (!sameFile() || imageStamp(this.path) !== this.images || !visible.has(hash(this.readCurrent()))) throw new Error();
      let emptied = false;
      try {
        // Every admission comes here while it is latched, so a reader that holds the WAL must not cost it the busy timeout.
        this.database.pragma("busy_timeout = 0");
        const [result] = this.database.pragma("wal_checkpoint(TRUNCATE)") as { busy: number; log: number }[];
        emptied = result?.busy === 0 && result.log === 0;
      } catch (error) {
        // The driver's TypeError: a cursor of this connection is still open.
        const code = (error as { code?: unknown }).code;
        if (!(error instanceof TypeError) && !["SQLITE_FULL", "SQLITE_BUSY", "SQLITE_LOCKED"].includes(String(code))) throw error;
      } finally { this.database.pragma("busy_timeout = 3000"); }
      // Only what the checkpoint itself may have changed is accounted for.
      this.images = imageStamp(this.path);
      if (!emptied) return false;
      if (!sameFile() || (lstatSync(`${this.path}-wal`, { throwIfNoEntry: false })?.size ?? 0) > 0) throw new Error();
      const point = checkpoint(this.database);
      if (point.epoch !== target.epoch || point.installation !== target.installation || hash(policy(this.database)) !== hash(target.policy) || ownerIdentity(this.database) !== target.owner
        || hash(fileIdentity(this.path)) !== hash(target.file) || restore(this.path) !== target.restore) throw new Error();
      assertDurability(this.database);
      try { this.#publish(target); }
      catch (error) {
        if (this.#spaceFault) return false;
        // As after any failed confirmation, a later process finds what this fence published before, not a record of this attempt.
        try { publish(this.path, this.#published); } catch { /* Stays latched either way. */ }
        throw error;
      }
    } catch { this.#settlement = null; return false; }
    this.#base = target; this.#published = target; this.pending = false;
    this.failed = false; this.#settlement = null; this.#latch = undefined; this.#first = undefined;
    return true;
  }
  /** Every publication of an owned transaction; remembers what a failed one may have left visible, and whether only space was missing. */
  #publish<T extends WitnessPayload>(payload: T): T {
    this.#attempted.add(hash(witnessPayloadSchema.parse(payload)));
    try {
      const published = publish(this.path, payload);
      this.#attempted.clear(); this.#spaceFault = false;
      return published;
    } catch (error) { this.#spaceFault = outOfSpace(error, "ENOSPC"); throw error; }
  }
  /**
   * The refusal of an unconfirmed publication. It says that only space is missing while that is so: in the transaction
   * the lack of space failed, and after it as long as `#regain` may still settle it.
   */
  #pendingError(committed?: true, diagnostic?: FenceDiagnostic, cause?: unknown): SecurityFenceError {
    return this.#spaceFault && (this.#settlement !== null || this.#owner !== null) ? new SecurityFenceSpaceError(committed, diagnostic, cause)
      : new SecurityFenceError("security_fence_pending", committed, diagnostic, cause);
  }
  /** After a latched transaction ended: `#regain` may settle it as `target` if only space was missing. */
  #awaitSpace(target: Record): void {
    if (!this.#spaceFault || this.database.inTransaction) return;
    // Only the owned execution that just ended may account for the image it left.
    try { this.images = imageStamp(this.path); this.#settlement = { target, visible: new Set([hash(target), hash(this.#published), ...this.#attempted]) }; } catch { /* Stays latched. */ }
  }
  /**
   * One facade call. The outermost call (no other call running) is the
   * write boundary: it is admitted by `assert`, and a write that no
   * transaction holds yet gets its own explicit transaction, which this call
   * owns and commits. A statement inside an open transaction joins its owner,
   * and a provider's BEGIN (or SAVEPOINT) opens an owner for its later
   * statements. Every statement that ends the outer transaction by COMMIT,
   * END or the outermost RELEASE is preceded by the prepared witness. Only
   * the outermost call settles a transaction that ended: it confirms a
   * committed prepared E1, proves a rollback before confirming E0, and
   * latches an outcome it cannot prove. A nested call (inside a transaction
   * function) never settles one, and nothing writes once its transaction
   * ended inside the outer call.
   */
  execute<T>(operation: () => T, readonly: boolean, kind: SqliteOperation = STATEMENT): T {
    return this.#depth > 0 ? this.#nested(operation, readonly, kind) : this.#watched(() => this.#execute(operation, readonly, kind));
  }
  #execute<T>(operation: () => T, readonly: boolean, kind: SqliteOperation): T {
    const control = controlOf(kind);
    // A provider's open transaction that found no space for its witness may still be rolled back, and only that ends it.
    // Compiling the statement runs nothing.
    if (this.failed && this.#spaceFault && this.#owner && this.database.inTransaction) {
      if (kind.kind === "prepare") return operation();
      if (control === "rollback") return this.#observe(operation, kind, control);
    }
    this.#enter();
    if (kind.kind === "batch" && batchHasTransactionControl(kind.source)) throw new FenceTransactionError("batch_control");
    const owner = this.#owner;
    // After a failed COMMIT that left the transaction active, only a rollback or a read may run.
    if (owner?.phase === "commit_failed" && control !== "rollback" && !(readonly && control === null)) throw new FenceTransactionError("commit_failed");
    if (!readonly) { assertDurability(this.database); this.images = imageStamp(this.path); }
    if (!owner && !readonly && kind.kind !== "pragma" && control === null) return this.#settled(() => this.#own("immediate", operation, true));
    return this.#settled(() => this.#observe(operation, kind, control));
  }
  /** A transaction function: the outermost one owns an explicit transaction; inside an open one it is a savepoint. */
  transaction<T>(mode: SqliteTransactionMode, body: () => T): T {
    if (this.#depth > 0) {
      if (!this.database.inTransaction) throw new FenceTransactionError(this.#owner ? "ended" : "autocommit");
      return this.#nested(() => this.#savepoint(body), true, STATEMENT);
    }
    return this.#watched(() => this.#transaction(mode, body));
  }
  #transaction<T>(mode: SqliteTransactionMode, body: () => T): T {
    this.#enter();
    const owner = this.#owner;
    if (owner?.phase === "commit_failed") throw new FenceTransactionError("commit_failed");
    if (owner) return this.#settled(() => this.#observe(() => this.#savepoint(body), STATEMENT, null));
    assertDurability(this.database); this.images = imageStamp(this.path);
    return this.#settled(() => this.#own(mode, body));
  }
  /** Admission of an outermost call: the external checks, and no transaction outside an owner. */
  #enter(): void {
    this.#assert();
    const owner = this.#owner;
    if (owner && !this.database.inTransaction) {
      // Only raw use of the connection ends a transaction unobserved.
      if (owner.phase !== "ended") { owner.phase = "ended"; owner.outcome = "ambiguous"; }
      this.#finish();
    }
    if (!this.#owner && this.database.inTransaction) { this.failed = true; throw this.#latching(new FenceTransactionError("unowned")); }
  }
  /**
   * Runs an outermost call and then accounts for the image it left. Only a
   * completed owned execution may account for SQLite's own writes, WAL
   * creation/checkpointing or rollback. Outside changes are refused by assert
   * BEFORE the next admitted effect, even if SQLite cached its epoch. A stamp
   * that cannot be read latches; when the call itself failed, its failure is
   * the first and is the one thrown, otherwise the stamp's failure is the
   * cause of `security_fence_pending`. After a COMMIT this call observed
   * succeed (and its settlement, which confirmed the witness), that error is
   * `committed` with the `confirm` phase: the transaction stays committed.
   */
  #settled<T>(operation: () => T): T {
    this.#committed = false; this.#committedFault = null;
    let result!: T, threw = false, failure: unknown;
    try { result = operation(); } catch (error) { threw = true; failure = error; }
    if (!this.failed) {
      try { this.images = imageStamp(this.path); }
      catch (error) { const fault = this.#stampFault(error, "confirm"); if (!threw) throw fault; }
    }
    if (threw) throw failure;
    return result;
  }
  /**
   * Latches after an image stamp that could not be read and returns the error
   * to report: `security_fence_pending` with the stamp's failure as its cause,
   * and, only after a COMMIT the current outermost call observed succeed,
   * `committed` with a bounded diagnostic (`phase`, `unreadable`, `committed`).
   */
  #stampFault(error: unknown, phase: "commit" | "confirm"): SecurityFenceError {
    this.failed = true; this.#latch = error;
    if (!this.#committed) return this.#latching(new SecurityFenceError("security_fence_pending", undefined, undefined, error));
    return this.#committedFault = this.#latching(new SecurityFenceError("security_fence_pending", true, { phase, reason: "unreadable", commit: "committed" }, error));
  }
  /**
   * The outermost call's own explicit transaction around `body`: BEGIN, the
   * body, the prepared witness, COMMIT, then settlement. Nothing runs between
   * the preparation and the driver's COMMIT. `statement`: the body is the one
   * statement of a write call (not a transaction function), whose own writes
   * (cache spills) are accounted for as soon as it returns, as a nested
   * statement's are; a transaction function's statements account for theirs.
   */
  #own<T>(mode: SqliteTransactionMode, body: () => T, statement = false): T {
    this.#depth = 1;
    try {
      this.#sql.begin[mode].run();
      const owner: TransactionOwner = this.#owner = newOwner();
      let result: T;
      try {
        result = body();
        if (isThenable(result)) throw new TypeError("Transaction function cannot return a promise");
        if (statement) this.#restamp(false);
      } catch (error) {
        this.#abort(owner, error);
        throw error;
      }
      // The body caught a fatal fence failure (a refused or failed publication):
      // nothing of the transaction commits, and the latch stays. A stamp fault
      // after a COMMIT inside the body that committed keeps its own committed error.
      if (this.failed) {
        this.#abort(owner);
        throw this.#committedFault ?? this.#pendingError(undefined, { phase: "commit", reason: "publication", commit: "not_committed" }, this.#latch ?? causeOf(this.#first));
      }
      // The body caught a failed nested COMMIT, or a statement of the body ended
      // the transaction: the call fails, and an active transaction is rolled back
      // (and proved) rather than committed or left open.
      if (owner.phase !== "open" || !this.database.inTransaction) {
        const reason = owner.phase === "commit_failed" ? "commit_failed" : "ended";
        this.#abort(owner);
        throw new FenceTransactionError(reason);
      }
      // Every application statement of the transaction has run; none may run
      // until it ends. The prepared witness is published here, immediately
      // before COMMIT; a failure rolls back instead of committing.
      try { this.#prepare(owner); } catch (error) { this.#abandon(owner); throw error; }
      owner.phase = "committing";
      try { this.#sql.commit.run(); }
      catch (error) {
        // Still active: the owner may prove a rollback. Ended: COMMIT may or
        // may not have committed, so it proves neither.
        if (this.database.inTransaction) { owner.phase = "commit_failed"; this.#abort(owner, error); }
        else { owner.phase = "ended"; owner.outcome = "ambiguous"; owner.cause = error; }
        throw error;
      }
      owner.phase = "ended"; owner.outcome = "committed"; this.#committed = true;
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
   * with `security_fence_pending`, whose cause is the failure that led here.
   */
  #abort(owner: TransactionOwner, cause?: unknown): void {
    if (owner.phase === "ended") return;
    owner.phase = "ended"; owner.outcome = "ambiguous";
    if (!this.database.inTransaction) { owner.cause = cause; return; }
    const failure = (error: unknown) => { this.failed = true; return this.#latching(new SecurityFenceError("security_fence_pending", undefined, { phase: "rollback", reason: "rollback_failed", commit: "not_committed" }, cause ?? error)); };
    try { this.#sql.rollback.run(); } catch (error) { throw failure(error); }
    if (this.database.inTransaction) throw failure(undefined);
    owner.outcome = "rolled_back";
  }
  /** `#abort` after a failure that already latched and is the one to report. */
  #abandon(owner: TransactionOwner): void {
    try { this.#abort(owner); } catch { /* Latched; the first failure is reported. */ }
  }
  #savepoint<T>(body: () => T): T {
    this.#sql.savepoint.run();
    let result: T;
    try {
      result = body();
      if (isThenable(result)) throw new TypeError("Transaction function cannot return a promise");
    } catch (error) {
      // A savepoint that cannot be undone leaves an unknown transaction: latch.
      if (this.database.inTransaction) try { this.#sql.rollbackTo.run(); this.#sql.release.run(); } catch { this.failed = true; throw this.#latching(new SecurityFenceError("security_fence_pending", undefined, { phase: "rollback", reason: "rollback_failed", commit: "not_committed" }, error)); }
      throw error;
    }
    try { this.#sql.release.run(); } catch (error) { this.failed = true; throw this.#latching(new SecurityFenceError("security_fence_pending", undefined, { phase: "rollback", reason: "rollback_failed", commit: "not_committed" }, error)); }
    return result;
  }
  /** An outermost call inside the open transaction (or opening one): run it, interpret the transition, settle. */
  #observe<T>(operation: () => T, kind: SqliteOperation, control: TransactionControl): T {
    const before = this.database.inTransaction, savepoint = this.#savepointOf(kind, before);
    const owner = this.#owner;
    if (owner && control === "commit") {
      // The outermost COMMIT, END or RELEASE of a provider's transaction: prepare first, or roll back.
      if (this.#ends(owner, kind)) try { this.#prepare(owner); } catch (error) { this.#abandon(owner); this.#finish(); throw error; }
      owner.phase = "committing";
    }
    let result!: T, failure: unknown, threw = false;
    this.#depth = 1;
    try { result = operation(); } catch (error) { threw = true; failure = error; }
    finally { this.#depth = 0; this.#transition(before, control, threw, savepoint, failure); }
    this.#finish();
    if (threw) throw failure;
    return result;
  }
  #nested<T>(operation: () => T, readonly: boolean, kind: SqliteOperation): T {
    // A latched fence (a failed publication or rollback the body caught) runs nothing more in this call.
    if (this.failed) throw this.#pendingError();
    if (kind.kind === "batch" && batchHasTransactionControl(kind.source)) throw new FenceTransactionError("batch_control");
    const control = controlOf(kind), before = this.database.inTransaction;
    // Inside one outer call nothing writes or opens a transaction once none is
    // open: a transaction that ended there never continues under its E1.
    if (!before && (control !== null || (!readonly && kind.kind !== "pragma"))) throw new FenceTransactionError(this.#owner ? "ended" : "autocommit");
    if (this.#owner?.phase === "committing" || this.#owner?.phase === "commit_failed") throw new FenceTransactionError(this.#owner.phase);
    this.#liveImage();
    const savepoint = this.#savepointOf(kind, before), owner = this.#owner;
    if (owner && control === "commit") {
      // A COMMIT inside a transaction function ends the outer transaction: it is prepared like the owner's own.
      if (this.#ends(owner, kind)) this.#prepare(owner);
      owner.phase = "committing";
    }
    let threw = false, failure: unknown;
    try { return operation(); }
    catch (error) { threw = true; failure = error; throw error; }
    finally { this.#transition(before, control, threw, savepoint, failure); this.#restamp(threw); }
  }
  /**
   * The savepoint statement `kind` runs, when the owner needs its name: to
   * open a transaction by SAVEPOINT, or inside a transaction a SAVEPOINT opened.
   * A name it cannot read there is refused before the statement runs.
   */
  #savepointOf(kind: SqliteOperation, before: boolean): SavepointStatement | null {
    const statement = kind.kind === "statement" ? savepointStatement(kind.source) : null;
    if (!statement) return null;
    const tracked = before ? this.#owner?.savepoints != null : statement.action === "savepoint";
    if (tracked && statement.name === null) throw new FenceTransactionError("savepoint");
    return tracked ? statement : null;
  }
  /**
   * Whether a COMMIT-class statement ends the outer transaction: COMMIT and
   * END do; RELEASE does only for the first savepoint of a transaction a
   * SAVEPOINT opened, never in one BEGIN opened.
   */
  #ends(owner: TransactionOwner, kind: SqliteOperation): boolean {
    if (!this.database.inTransaction) return false;
    const statement = kind.kind === "statement" ? savepointStatement(kind.source) : null;
    if (statement?.action !== "release") return true;
    if (owner.savepoints === null || statement.name === null) return false;
    return owner.savepoints.lastIndexOf(statement.name) === 0;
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
    } catch (error) { this.failed = true; throw this.#latching(new SecurityFenceError("security_fence_recovery_required", undefined, { phase: "admission", reason: "witness_changed", commit: "none" }, error)); }
  }
  /**
   * After a nested statement, whether or not it threw: account for SQLite's own
   * writes in the owned transaction (cache spills, savepoints), so the next
   * statement never mistakes them for an outside change. A stamp that cannot
   * be read latches and is kept as the latch's cause. When the statement
   * itself threw, its failure is the first and propagates unchanged; otherwise
   * the error is `security_fence_pending` with the stamp's failure as its
   * cause, `committed` only when that statement was a COMMIT the owner observed.
   */
  #restamp(threw: boolean): void {
    if (this.failed) return;
    try { this.images = imageStamp(this.path); }
    catch (error) {
      const fault = this.#stampFault(error, "commit");
      if (!threw) throw fault;
    }
  }
  /** What the end of one statement shows about the owned transaction, and the savepoint names it changed. */
  #transition(before: boolean, control: TransactionControl, threw: boolean, savepoint: SavepointStatement | null, failure: unknown): void {
    const after = this.database.inTransaction, owner = this.#owner;
    // A ROLLBACK of an open transaction that threw latches, whether or not the transaction ended.
    if (control === "rollback" && threw && before) { this.failed = true; this.#latching(failure); }
    if (!before && after) {
      // A statement (a provider's BEGIN or SAVEPOINT) opened the transaction that later calls join.
      if (!owner) this.#owner = newOwner(savepoint?.action === "savepoint" ? [savepoint.name!] : null);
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
      if (owner.outcome === "ambiguous") owner.cause = failure;
      else if (owner.outcome === "committed") this.#committed = true;
      return;
    }
    if (!threw && savepoint && owner.savepoints) {
      const index = owner.savepoints.lastIndexOf(savepoint.name!);
      if (savepoint.action === "savepoint") owner.savepoints.push(savepoint.name!);
      else if (index >= 0) owner.savepoints.length = savepoint.action === "release" ? index : index + 1;
    }
    if (owner.phase === "committing") {
      owner.phase = threw ? "commit_failed" : "open";
      // A prepared transaction that is still open after its statement returned
      // would let later statements run after the preparation: latch.
      if (!threw && owner.prepared) this.failed = true;
    }
  }
  /** Settles an ended transaction once: confirm a commit, prove a rollback, or latch an outcome it cannot prove. */
  #finish(): void {
    const owner = this.#owner;
    if (!owner || owner.phase !== "ended") return;
    this.#owner = null;
    // No fenced effect announced anything; a latched fence publishes nothing more.
    if (owner.epoch === null) return;
    if (this.failed) { if (owner.outcome === "rolled_back") this.#awaitSpace(this.#base); return; }
    // The announced or prepared witness stays: neither a commit nor a rollback is inferred.
    if (owner.outcome !== "committed" && owner.outcome !== "rolled_back") {
      this.failed = true;
      // SQLite itself ends a transaction whose COMMIT finds no space. What the database then holds is read later, never inferred.
      if (outOfSpace(owner.cause, "SQLITE_FULL")) { this.#spaceFault = true; this.#awaitSpace(this.#base); }
      throw this.#latching(this.#pendingError(undefined,
        { phase: "commit", reason: owner.prepared ? "commit_unknown" : "unobserved_end", commit: "unknown" }, owner.cause));
    }
    this.#confirm(this.#prove(owner.outcome, owner));
  }
  /**
   * The epoch function of the fixed triggers, inside SQLite's step: it
   * requires the outermost call's open owned transaction, performs no SQL,
   * and at the transaction's first fenced effect chooses a fresh E1 (never
   * E0) and a fresh nonce, and publishes the announcement before the row
   * changes. Every later fenced row of the transaction writes the same E1.
   * Below step 54 the historical pending record is published instead.
   */
  #epochFor(observed: unknown, legacy: boolean): string {
    if (this.failed) throw this.#pendingError();
    const owner = this.#owner;
    if (this.#depth === 0 || !owner || !this.database.inTransaction) throw new FenceTransactionError(owner ? "ended" : "unowned");
    if (owner.phase !== "open") throw new FenceTransactionError(owner.phase === "ended" ? "ended" : owner.phase);
    // The checkpoint inside the transaction is E0, or E1 after an earlier fenced row.
    if (!legacy && (typeof observed !== "string" || (observed !== this.#base.epoch && observed !== owner.epoch))) {
      this.failed = true; throw this.#latching(new SecurityFenceError("security_fence_recovery_required", undefined, { phase: "announce", reason: "tuple", commit: "not_committed" }));
    }
    if (owner.epoch === null) {
      // All ordinary execution was admitted and checked before reaching the
      // statement; verify external state again at the actual security row boundary.
      try {
        const stat=lstatSync(this.path),current=this.readCurrent();
        if(stat.dev!==this.inode.dev || stat.ino!==this.inode.ino || hash(current)!==hash(this.#published)) throw new Error();
      } catch (error) {
        this.failed=true;throw this.#latching(new SecurityFenceError("security_fence_recovery_required", undefined, { phase: "announce", reason: "witness_changed", commit: "not_committed" }, error));
      }
      const epoch = freshEpoch(this.#base.epoch), nonce = randomBytes(32).toString("hex");
      owner.epoch = epoch;
      this.pending = true;
      try {
        this.#published = this.#epochTriggers
          ? this.#publish(announcementSchema.parse({ format: 3, purpose: "ordinary", state: "announced", base: this.#base, nextEpoch: epoch, nonce }))
          : this.#publish({ ...this.#base, state: "pending" });
      } catch (error) { this.failed=true; throw this.#latching(this.#pendingError(undefined, { phase: "announce", reason: "publication", commit: "not_committed" }, error)); }
    }
    return owner.epoch;
  }
  /**
   * The prepared witness, immediately before the statement that ends the outer
   * transaction by COMMIT, after every application statement of the
   * transaction ran, with every constraint that is not deferred to COMMIT. On this same connection it reads the final
   * checkpoint, policy and owner, and checks the live binding: the witness is
   * the announcement this fence published, the same file at the path, the
   * same installation and restore state, and the image this owner accounted
   * for. Then it publishes `prepared` durably, binding E0, E1, the nonce and
   * the final policy and owner by their digest.
   *
   * When savepoints undid every fenced effect the checkpoint is E0 again: no
   * E1 is prepared, and the base tuple must hold before the remaining
   * unfenced work may commit and E0 be confirmed. Historical triggers (below
   * step 54) prepare nothing. Any failure latches and rolls back.
   */
  #prepare(owner: TransactionOwner): void {
    if (owner.epoch === null || !this.#epochTriggers) return;
    let reason: FenceFailureReason = "unreadable";
    let prepared: OrdinaryPreparation;
    try {
      reason = "witness_changed";
      if (owner.prepared || this.#published.format !== 3 || this.#published.state !== "announced") throw new Error();
      const announced = this.#published;
      const stat = lstatSync(this.path), current = this.readCurrent();
      // The image is compared before this preparation reads anything: since the
      // last statement accounted for it, nothing outside SQLite changed the
      // database or its WAL, even at the same inode.
      if (hash(current) !== hash(announced) || stat.dev !== this.inode.dev || stat.ino !== this.inode.ino || imageStamp(this.path) !== this.images
        || hash(fileIdentity(this.path)) !== hash(this.#base.file) || restore(this.path) !== this.#base.restore) throw new Error();
      reason = "unreadable";
      const point = checkpoint(this.database);
      reason = "tuple";
      if (point.installation !== this.#base.installation) throw new Error();
      reason = "unreadable";
      const finalPolicy = policy(this.database), finalOwner = ownerIdentity(this.database);
      reason = "tuple";
      if (point.epoch === this.#base.epoch) {
        if (hash(finalPolicy) !== hash(this.#base.policy) || finalOwner !== this.#base.owner) throw new Error();
        return;
      }
      if (point.epoch !== owner.epoch || point.epoch !== announced.nextEpoch) throw new Error();
      reason = "durability";
      assertDurability(this.database);
      reason = "publication";
      const fields = { format: 3, purpose: "ordinary", state: "prepared", base: announced.base, nextEpoch: announced.nextEpoch, nonce: announced.nonce,
        policy: finalPolicy, owner: finalOwner } as const;
      prepared = this.#publish(preparationSchema.parse({ ...fields, digest: preparedDigest(fields) }));
    } catch (error) {
      this.failed = true;
      throw this.#latching(this.#pendingError(undefined, { phase: "prepare", reason, commit: "not_committed" }, error));
    }
    this.#published = prepared; owner.prepared = prepared;
  }
  /**
   * The live owner's proof of an ended transaction, from one observation of
   * the checkpoint: the confirmed record it allows, and whether the checkpoint
   * shows a commit. Every case needs the live binding unchanged: the witness
   * this fence published (the announcement, the preparation or the historical
   * pending record, nothing else), the same file at the path, the
   * installation and the restore state. E0 (a proved rollback, or a commit
   * after savepoints undid every fenced effect) also needs the trusted policy
   * and owner; a prepared E1 never ends at E0 by its COMMIT. A changed
   * checkpoint is accepted only after a COMMIT the owner observed: at step 54
   * as exactly the prepared E1 with its prepared policy and owner, whose
   * confirmed record startup recovery would also publish; below it any new
   * epoch from the historical triggers, with the final policy and owner. Any
   * read error or mismatch latches and writes nothing: the witness this fence
   * published, or whatever replaced it, stays as it is.
   */
  #prove(outcome: "committed" | "rolled_back", owner: TransactionOwner): { next: Record; committed: true | undefined; commit: FenceCommitKnowledge } {
    let committed: true | undefined, reason: FenceFailureReason = "unreadable";
    const commit: FenceCommitKnowledge = outcome === "committed" ? "committed" : "not_committed";
    try {
      const point = checkpoint(this.database);
      const base = point.epoch === this.#base.epoch;
      if (!base) committed = true;
      reason = "witness_changed";
      const stat = lstatSync(this.path), current = this.readCurrent();
      if (!current || hash(current) !== hash(this.#published) || !this.pending || stat.dev !== this.inode.dev || stat.ino !== this.inode.ino
        || hash(fileIdentity(this.path)) !== hash(this.#base.file) || point.installation !== this.#base.installation || restore(this.path) !== this.#base.restore) throw new Error();
      reason = "unreadable";
      const finalPolicy = policy(this.database), finalOwner = ownerIdentity(this.database);
      reason = "tuple";
      let next: Record;
      if (base) {
        if (hash(finalPolicy) !== hash(this.#base.policy) || finalOwner !== this.#base.owner || (outcome === "committed" && owner.prepared)) throw new Error();
        next = this.#base;
      } else if (outcome !== "committed") throw new Error();
      else if (this.#epochTriggers) {
        const prepared = owner.prepared;
        if (!prepared || point.epoch !== prepared.nextEpoch || point.epoch !== owner.epoch || hash(finalPolicy) !== hash(prepared.policy) || finalOwner !== prepared.owner) throw new Error();
        next = confirmedFromPrepared(prepared);
      } else next = { ...this.#base, installation: point.installation, epoch: point.epoch, state: "confirmed", policy: finalPolicy, owner: finalOwner };
      reason = "durability";
      assertDurability(this.database);
      return { next, committed, commit };
    } catch (error) { this.failed = true; throw this.#latching(new SecurityFenceError("security_fence_pending", committed, { phase: "confirm", reason, commit: committed ? "committed" : commit }, error)); }
  }
  /**
   * Publishes the confirmed witness the proof allowed. A publication that
   * failed, even after its rename became visible, is replaced by what this
   * fence published before (the exact prepared or announced witness) so that
   * a later process accepts only that evidence. The first failure stays the
   * cause even when putting the earlier witness back fails too. A
   * record that only lacked space is confirmed later (`#regain`).
   */
  #confirm({ next, committed, commit }: { next: Record; committed: true | undefined; commit: FenceCommitKnowledge }): void {
    try { this.#publish(next); }
    catch (first) {
      this.failed = true;
      this.#awaitSpace(next);
      let republished = true;
      try { publish(this.path, this.#published); }
      catch (second) {
        republished = false; // Keep the original uncertainty; never announce success.
        if (!outOfSpace(second, "ENOSPC")) this.#settlement = null;
      }
      throw this.#latching(this.#pendingError(committed, { phase: "confirm", reason: "publication", commit: committed ? "committed" : commit, republished }, first));
    }
    this.#base = next; this.#published = next; this.pending = false;
  }
}

/** The bounded admission diagnostic of a refused witness; never throws. */
function admissionReason(path: string, database: Database.Database): FenceFailureReason {
  try {
    const version = database.prepare("SELECT max(version) FROM schema_migrations").pluck().get() as number;
    const inspection = SecurityFence.inspectWitness(path, database, version);
    return inspection.reason ?? (inspection.phase === "prepared" ? "unrecovered" : "tuple");
  } catch { return "unreadable"; }
}

/** Additional floor for restored scheduled work. Does not replace the restore-request journal. */
export function securityRecoveryBoundary(database: string): { receipt:string;createdAt:string;restore:string|null } | null {
  if(!existsSync(dirname(resolve(database))))return null;
  database=join(realpathSync(dirname(resolve(database))),basename(database));
  if (!existsSync(securityFenceRoot(database))) return null;
  let record: Record | null;
  try { record=read(database); } catch { throw new SecurityFenceError("security_fence_recovery_required"); }
  if (!record || record.state!=="confirmed") throw new SecurityFenceError("security_fence_recovery_required");
  return record.receipt && record.recoveredAt ? {receipt:record.receipt,createdAt:record.recoveredAt,restore:record.restore} : null;
}
