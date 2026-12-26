import { SecurityFenceError, securityRecoveryBoundary } from "../../infrastructure/sqlite";
import { admitWithRetry } from "@/server/database-admission";
import { join, resolve } from "node:path";
import type { BackupOperations } from "./backup-operations";
import { ownerKey, ownsRecord, type BackupOwner } from "./backup-owner";
import { BackupError, type BackupPolicy } from "./policy";
import { readRecord, recordHash, writeRecord } from "./records";
import type { BackupCopyDto } from "@/shared/contracts/backup-results";
import { RESTORE_CONFIRMATION } from "@/shared/contracts/backup-operations";
import { acknowledgeVerifiedControllerRestoreRequest, executeControllerRestoreRequest, findControllerRestoreRequest, finishControllerRestoreRequest, interruptUnpreparedRestoreRequests, requestControllerRestore, RestoreRequestError, type RestoreRequestPolicy } from "@/server/restore-requests";
import { FINISHED_RESTORE_HANDOFF_STATES, getOwnedRestoreStatus, restoreHandoffSchema, type ControllerBackupManifest, type RestoreActor, type RestoreHandoff } from "@/server/infrastructure/sqlite";
import { privateDirectory } from "@/server/private-storage";
import type { AuthenticationMode, AuthenticationPolicy, AuthenticationStore } from "@/server/modules/authentication";
import type { IdentityStore } from "@/server/modules/identity";
import { BackupCatalog } from "./catalog";

// The handoff schema is shared with the security fence's read-only observation, so both accept the same records.
const handoffSchema = restoreHandoffSchema;
export type { RestoreHandoff };
const handoffPath = (database: string) => join(privateDirectory(`${database}.backup-operations`), "handoff.json");
/** A restore handoff awaits completion by controller startup; distinct from an unreadable record. */
export class BackupHandoffPendingError extends Error {
  constructor() {
    super("Start the controller to complete restore authentication recovery before offline administration.");
    this.name = "BackupHandoffPendingError";
  }
}
/** Offline transports must not trust a replaced database before startup finishes its security fence. */
export function assertBackupHandoffCompleted(database: string): void {
  const record = readRecord(join(`${database}.backup-operations`, "handoff.json"), handoffSchema);
  if (record?.state === "executing") throw new BackupHandoffPendingError();
}
/** Read-only guard called under canonical ownership; does not run recovery. */
export function assertNoUnfinishedBackupHandoff(database: string): RestoreHandoff | null {
  const record = readRecord(join(`${database}.backup-operations`, "handoff.json"), handoffSchema);
  if (record && !FINISHED_RESTORE_HANDOFF_STATES.has(record.state)) throw new BackupError("backup_busy", 409);
  return record;
}
/** Protected maintenance may acknowledge only a completely verified matching move. */
export function preflightSecurityRecoveryHandoff(database:string):RestoreHandoff|null {
  const record=readRecord(join(`${database}.backup-operations`,"handoff.json"),handoffSchema);
  if(record?.state!=="executing") return assertNoUnfinishedBackupHandoff(database);
  const journal=getOwnedRestoreStatus(database);
  if(!journal || journal.state!=="verified" || journal.operationId!==record.operationId) throw new BackupError("backup_invalid");
  return record;
}
/** Only called after protected quarantine. Never rewrites the captured authentication policy. */
export function acknowledgeRecoveredBackupHandoff(database: string): void {
  const record = preflightSecurityRecoveryHandoff(database);
  if (record?.state !== "executing") return;
  const journal = getOwnedRestoreStatus(database);
  if (!journal || journal.state !== "verified" || journal.operationId !== record.operationId) throw new BackupError("backup_invalid");
  acknowledgeVerifiedControllerRestoreRequest(database,record.actor,record.operationId);
  record.state = "verified";
  writeRecord(handoffPath(database), record);
}
/** What the recorded specification permits after the shutdown. Nobody is signed in then; the last decision was made before the drain. */
function executionPolicy(record: RestoreHandoff, policy: BackupPolicy, catalog: BackupCatalog): RestoreRequestPolicy {
  return {
    authorize(actorId, backupId) {
      if (record.actor.actorId !== actorId || record.actor.backupId !== backupId) throw new BackupError("backup_forbidden", 403);
      if (record.format === 3 || record.local) return;
      if (!policy.uiActions.includes("restore") || (record.format === 1 ? record.authentication?.mode : record.executionMode) !== "token" || record.actor.actorId !== `installation:${record.authentication?.token?.id}`) throw new BackupError("backup_forbidden", 403);
    },
    resolveBackup: id => catalog.path(id),
  };
}

/**
 * Called under the controller lock before opening ordinary SQLite. It settles
 * the records of a restore that was cut off, so it writes before the database
 * itself is admitted, but only when there is one to settle.
 */
export function recoverBackupHandoff(database: string, attachments: string, policy: BackupPolicy): RestoreHandoff | null {
  const record = readRecord(join(`${database}.backup-operations`, "handoff.json"), handoffSchema);
  if (!record) { interruptUnpreparedRestoreRequests(database); return null; }
  if (record.state === "executing") {
    const catalog = new BackupCatalog(policy.directory, privateDirectory(`${database}.backup-operations`));
    try { executeControllerRestoreRequest(database, attachments, record.actor, executionPolicy(record, policy, catalog)); }
    catch (error) {
      // With a journal the replacement has begun and only its completion is safe. Without one nothing was
      // replaced: a copy that has gone or cannot be staged must not keep the intact installation from starting.
      if (record.format !== 3 || getOwnedRestoreStatus(database, record.operationId)) throw error;
      endHandoff(database, record, "failed");
      return null;
    }
    return record; // Security fence must finish before any listener is constructed.
  }
  if (record.state === "requested" || record.state === "maintenance") endHandoff(database, record, "interrupted");
  else if (record.state === "failed" || record.state === "interrupted") finishControllerRestoreRequest(database, record.actor, record.operationId, record.state);
  interruptUnpreparedRestoreRequests(database);
  return null;
}
/** The handoff first: `recoverBackupHandoff` carries a finished one over to its request, never the reverse. */
function endHandoff(database: string, record: RestoreHandoff, state: "failed" | "interrupted"): void {
  record.state = state; writeRecord(handoffPath(database), record);
  finishControllerRestoreRequest(database, record.actor, record.operationId, state);
}
/** Replay after crash is safe; completion comes after all credential invalidation. */
export function finishBackupHandoff(database: string, record: RestoreHandoff, store: AuthenticationStore & Pick<IdentityStore, "listPrincipals" | "listPrincipalCredentials" | "revokeCredential">): void {
  const fence=securityRecoveryBoundary(database);
  if(!fence || fence.restore!==record.operationId) throw new SecurityFenceError("security_fence_recovery_required");
  // Reading the policy also checks this store's exact checkpoint. The captured
  // pre-restore token/policy remains historical handoff evidence, never new authority.
  store.getAuthenticationPolicy();
  const current=preflightSecurityRecoveryHandoff(database);
  if(!current || current.operationId!==record.operationId || current.state!=="verified") throw new SecurityFenceError("security_fence_recovery_required");
}
/** Who asks to restore which copy, under which key. */
export interface RestoreRequest { owner: BackupOwner; backupId: string; key: string }
/** The state of one restore. `backupId` is null for a copy the operator named by its path. */
export interface RestoreStatus { operationId: string; backupId: string | null; state: RestoreHandoff["state"]; createdAt: string }
/** An answer takes milliseconds. A connection whose end is never reported must not hold the accepted restore. */
export const RESTORE_ANSWER_MS = 60_000;
/** The catalogue name of a restore from a path; it has no entry. */
const OFFLINE_COPY = "offline-cli";
const restoreStatus = ({ operationId, backupId, state, createdAt }: { operationId: string; backupId: string; state: RestoreHandoff["state"]; createdAt: string }): RestoreStatus => ({ operationId, backupId: backupId === OFFLINE_COPY ? null : backupId, state, createdAt });

/**
 * The adapter of `backup.restore` on a running controller (D3-11). The request
 * is accepted by its first durable write; replacing the installation needs
 * the controller stopped, so it is a second step:
 *
 * 1. `accept` verifies the copy, takes the caller's last decision (`commit`)
 *    and records the request and its handoff. The controller keeps serving, so
 *    the answer can be delivered.
 * 2. `launch`, called once that answer has settled or is overdue, decides again on the
 *    stored principal's current grants and on the security fence, in the same
 *    admitted phase that enters maintenance. A refusal ends the request and
 *    the controller keeps running.
 * 3. After the drain the recorded specification alone decides. A session or a
 *    grant that ends during the drain does not stop half a restore.
 */
export class RestoreOperations {
  private working = false;
  /** The accepted request that waits for its launch; from then on until the process or its owner ends. */
  private accepted: { operationId: string; actor: RestoreActor } | null = null;
  private launched = false;
  private overdue: ReturnType<typeof setTimeout> | null = null;
  constructor(private readonly backups: BackupOperations, private readonly database: string, private readonly attachments: string, private readonly deps: {
    /** Reads the current policy and, with it, the security checkpoint. */
    authentication: () => AuthenticationPolicy;
    /** Immutable active boot mode; configured policy is captured separately at launch. */
    executionMode: () => AuthenticationMode;
    enterMaintenance: () => void;
    restart: (execute: () => void) => Promise<void>;
    /** A launch that was refused before anything stopped. */
    refused: (operationId: string, reason: string) => void;
    failure: (error: unknown) => void;
  }) {}
  async preview(id: string, signal?: AbortSignal): Promise<{ backup: BackupCopyDto; manifest: ControllerBackupManifest }> {
    return this.exclusive(async () => {
      const manifest = await this.backups.verifyCopy(id, signal);
      if (recordHash(manifest) !== recordHash(this.backups.catalog.manifest(id))) throw new BackupError("backup_invalid");
      const backup = this.backups.catalog.list().find(copy => copy.id === id);
      if (!backup) throw new BackupError("backup_missing", 404);
      return { backup: { ...backup, verification: "verified" }, manifest };
    });
  }
  /** `commit` is the caller's last decision, immediately before the first durable write. */
  async accept({ owner, backupId, key }: RestoreRequest, commit: () => Promise<void>, signal?: AbortSignal): Promise<RestoreStatus> {
    return this.exclusive(async () => {
      const executionMode = this.deps.executionMode();
      if (executionMode === "legacy") throw new BackupError("backup_forbidden", 403);
      const previous = readRecord(handoffPath(this.database), handoffSchema);
      if (previous?.state === "failed" || previous?.state === "interrupted") finishControllerRestoreRequest(this.database, previous.actor, previous.operationId, previous.state);
      const actor: RestoreActor = { actorId: ownerKey(owner), backupId, idempotencyKey: key };
      // The records are filed by name, and full authority had other names before an upgrade or a change of mode.
      // What this caller already restored under the key is the answer; replacing the data again would lose what came since.
      const done = findControllerRestoreRequest(this.database, value => value.state === "verified" && value.actor.idempotencyKey === key && value.actor.actorId !== actor.actorId && ownsRecord(owner, value.actor.actorId));
      if (done) {
        if (done.backupId !== backupId) throw new RestoreRequestError("conflict", "Restore idempotency key conflicts with a different request.");
        await commit();
        return restoreStatus(done);
      }
      const status = await requestControllerRestore(this.database, actor.actorId, { backupId, idempotencyKey: key, confirmation: RESTORE_CONFIRMATION }, {
        authorize: () => this.backups.assertAdmission(), resolveBackup: id => this.backups.catalog.path(id), commit,
      }, () => this.backups.verifyCopy(backupId, signal));
      if (status.state === "verified") return restoreStatus(status);
      try { writeRecord(handoffPath(this.database), { format: 3, principal: owner, actor, operationId: status.operationId, createdAt: status.createdAt, state: "requested", executionMode, authentication: null } satisfies RestoreHandoff); }
      catch (error) { finishControllerRestoreRequest(this.database, actor, status.operationId, "failed"); throw error; }
      this.accepted = { operationId: status.operationId, actor }; this.launched = false;
      this.overdue = setTimeout(() => this.launch(status.operationId), RESTORE_ANSWER_MS); this.overdue.unref?.();
      return restoreStatus(status);
    });
  }
  /**
   * Starts the accepted restore `operationId` names, once; another one starts
   * nothing. Its caller's answer has settled, delivered or not, or is overdue:
   * acceptance is durable. A controller that is
   * already stopping leaves the request to the next start, which ends it.
   */
  launch(operationId = this.accepted?.operationId): void {
    if (!this.accepted || this.launched || operationId !== this.accepted.operationId) return;
    this.launched = true;
    if (this.overdue) clearTimeout(this.overdue);
    this.overdue = null;
    void admitWithRetry(this.backups.admission, () => this.launchAdmitted(), { reserved: true }).catch(error => this.refuse(error));
  }
  private launchAdmitted(): void {
    if (!this.accepted || this.backups.stopping) return;
    const record = readRecord(handoffPath(this.database), handoffSchema);
    // Only the owner of the lock writes this record, so another one is damage: end, and say so.
    if (record?.format !== 3 || record.state !== "requested" || record.operationId !== this.accepted.operationId) throw new BackupError("backup_failed");
    if (!this.backups.permitted(record.principal)) throw new BackupError("backup_forbidden", 403);
    record.authentication = this.deps.authentication(); record.state = "maintenance";
    writeRecord(handoffPath(this.database), record);
    // Synchronous up to the first await: maintenance begins in the phase that decided.
    void (async () => {
      this.deps.enterMaintenance();
      await this.deps.restart(() => {
        // Every async drain completed; no auth/admin write can now race this fence.
        record.state = "executing"; writeRecord(handoffPath(this.database), record);
        executeControllerRestoreRequest(this.database, this.attachments, record.actor, executionPolicy(record, this.backups.policy, this.backups.catalog));
      });
    })().catch(error => {
      // `executing` stays replayable through S3b; do not erase recovery evidence.
      if (record.state !== "executing") endHandoff(this.database, record, "failed");
      this.deps.failure(error);
    });
  }
  /** Nothing was stopped or replaced: the request ends and the controller goes on. */
  private refuse(error: unknown): void {
    const accepted = this.accepted; this.accepted = null;
    // A stopping controller no longer owns the record; the next start ends the request.
    if (!accepted || this.backups.stopping) return;
    const { operationId, actor } = accepted;
    try {
      let record: RestoreHandoff | null = null;
      try { record = readRecord(handoffPath(this.database), handoffSchema); } catch { /* Damage stays for inspection. */ }
      if (record?.operationId === operationId && (record.state === "requested" || record.state === "maintenance")) endHandoff(this.database, record, "failed");
      // No handoff of its own is left to carry this end over to the request.
      else finishControllerRestoreRequest(this.database, actor, operationId, "failed");
    } catch { /* The next start ends what cannot be written now. */ }
    this.deps.refused(operationId, error instanceof BackupError ? error.code : "backup_failed");
  }
  /** One request by its ID, or the newest one its principal made under `key`. */
  status(request: { operationId: string } | { owner: BackupOwner; key: string }): RestoreStatus {
    const found = findControllerRestoreRequest(this.database, value => "operationId" in request ? value.operationId === request.operationId
      : value.actor.idempotencyKey === request.key && ownsRecord(request.owner, value.actor.actorId));
    if (!found) throw new BackupError("backup_missing", 404);
    const handoff = readRecord(handoffPath(this.database), handoffSchema);
    return restoreStatus(handoff?.operationId === found.operationId ? { ...found, state: handoff.state } : found);
  }
  /** One verification or acceptance at a time, and none once a restore was accepted. */
  private async exclusive<T>(action: () => Promise<T>): Promise<T> {
    this.backups.assertAdmission();
    if (this.working || this.accepted) throw new BackupError("backup_busy", 503);
    this.working = true;
    try { return await action(); } finally { this.working = false; }
  }
}

/**
 * Restores a copy from a path of the operator, under the held controller lock
 * and with no controller to drain. `commit` is the caller's last decision. The
 * same key resumes a restore that was cut off.
 */
export async function restoreOffline(paths: { database: string; attachments: string }, request: { owner: BackupOwner; path: string; key: string }, commit: () => Promise<void>): Promise<RestoreStatus> {
  // Before D3-11 an offline restore was recorded under the UID that ran it.
  const former = `local-uid:${process.getuid?.() ?? "unknown"}`;
  const resumed = findControllerRestoreRequest(paths.database, ({ actor }) => actor.actorId === former && actor.backupId === OFFLINE_COPY && actor.idempotencyKey === request.key);
  const actor: RestoreActor = { actorId: resumed ? former : ownerKey(request.owner), backupId: OFFLINE_COPY, idempotencyKey: request.key };
  // Every path has the same catalogue name, so the request itself cannot tell two copies apart: a finished
  // restore of one must not answer for another.
  const other = findControllerRestoreRequest(paths.database, ({ actor: known, source }) => known.actorId === actor.actorId && known.backupId === OFFLINE_COPY && known.idempotencyKey === request.key && source !== resolve(request.path));
  if (other?.state === "requested" || other?.state === "verified") throw new RestoreRequestError("conflict", "Restore idempotency key conflicts with a different request.");
  const policy: RestoreRequestPolicy = {
    authorize(actorId, backupId) { if (actorId !== actor.actorId || backupId !== actor.backupId) throw new BackupError("backup_forbidden", 403); },
    resolveBackup: () => request.path, commit,
  };
  await requestControllerRestore(paths.database, actor.actorId, { backupId: actor.backupId, idempotencyKey: actor.idempotencyKey, confirmation: RESTORE_CONFIRMATION }, policy);
  return restoreStatus(executeControllerRestoreRequest(paths.database, paths.attachments, actor, policy));
}
