import { securityRecoveryBoundary } from "./infrastructure/sqlite";
import { createHash, randomUUID } from "node:crypto";
import { closeSync, constants, fsyncSync, linkSync, lstatSync, mkdtempSync, openSync, opendirSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { z } from "zod";
import { BACKUP_LIMITS, parseManifest, readBoundedJson, sha256Schema, validateBackup, validateBackupFiles, backupCheckUnfinished, ensureStagingCapacity, stageVerifiedBackup, type ControllerBackupManifest } from "./infrastructure/sqlite";
import { acquireDatabaseOwnership } from "./infrastructure/sqlite";
import { durableJson, privateDirectory, syncDirectory } from "./private-storage";
import { getOwnedRestoreStatus, prepareOwnedRestore, recoverOwnedRestore, restoreActorSchema, type RestoreActor } from "./infrastructure/sqlite";

const requestInputSchema = z.object({ backupId: z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9._:-]{0,255}$/), idempotencyKey: z.string().min(1).max(256), confirmation: z.literal("replace-entire-installation") }).strict();
export type RestoreRequestInput = z.infer<typeof requestInputSchema>;
const recordSchema = z.object({
  formatVersion: z.literal(1), operationId: z.uuid(), actor: restoreActorSchema,
  createdAt: z.iso.datetime(), source: z.string().min(1).max(4096), manifestHash: sha256Schema,
  state: z.enum(["requested", "verified", "failed", "interrupted"]),
}).strict();
/** A refusal of the request itself, before anything was written. */
export class RestoreRequestError extends Error {
  constructor(readonly code: "conflict" | "changed" | "invalid" | "limit", message: string) { super(message); this.name = "RestoreRequestError"; }
}
const checksum = (value: unknown) => createHash("sha256").update(JSON.stringify(value)).digest("hex");
type Record = z.infer<typeof recordSchema>;
export interface RestoreRequestStatus { operationId: string; backupId: string; state: Record["state"]; createdAt: string }
export interface RestoreRequestPolicy {
  /** Must enforce installation authority and deployment policy, also at execution. */
  authorize(actorId: string, backupId: string): void;
  /** Resolves a catalog ID inside operator-controlled destinations; never a client path. */
  resolveBackup(backupId: string): string;
  /**
   * Called once, after verification and immediately before the first durable
   * write (also for a request that is already recorded): the caller's last
   * decision. A rejection leaves nothing changed.
   */
  commit?(): void | Promise<void>;
}
const status = (record: Record): RestoreRequestStatus => ({ operationId: record.operationId, backupId: record.actor.backupId, state: record.state, createdAt: record.createdAt });
const keyFor = (actor: RestoreActor) => checksum([actor.actorId, actor.idempotencyKey]);
function requestDirectory(databasePath: string): string { return privateDirectory(`${resolve(databasePath)}.restore-requests`); }
function readRecord(path: string, repairAlias = true): Record {
  const envelope = z.object({ payload: recordSchema, sha256: sha256Schema }).strict().parse(readBoundedJson(path, 32 * 1024, true, true));
  if (envelope.sha256 !== checksum(envelope.payload)) throw new Error("Corrupt restore request; preserve it for inspection.");
  // Complete an interrupted immutable publication only for its own known alias.
  if (lstatSync(path).nlink !== 1) {
    if (!repairAlias) throw new Error("Unfinished restore request publication prevents offline inspection.");
    const temporary = join(dirname(path), `.request-${envelope.payload.operationId}`), target = lstatSync(path);
    let alias;
    try { alias = lstatSync(temporary); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; if (lstatSync(path).nlink !== 1) throw new Error("Unsafe restore request alias."); }
    if (alias) {
      if (!alias.isFile() || target.nlink !== 2 || alias.dev !== target.dev || alias.ino !== target.ino) throw new Error("Unsafe restore request alias.");
      rmSync(temporary, { force: true }); syncDirectory(dirname(path));
    }
  }
  return envelope.payload;
}
function sameRequest(record: Record, actor: RestoreActor): void {
  if (record.actor.actorId !== actor.actorId || record.actor.idempotencyKey !== actor.idempotencyKey || record.actor.backupId !== actor.backupId) throw new RestoreRequestError("conflict", "Restore idempotency key conflicts with a different request.");
}
function assertRequestCapacity(directory: string): void {
  const entries = opendirSync(directory); let count = 0;
  try { while (entries.readSync()) if (++count >= 1024) throw new RestoreRequestError("limit", "Restore request history limit reached; operator review is required."); }
  finally { entries.closeSync(); }
}

/** The recorded request of `actor`, or null. A different request under the same key is refused. */
function recorded(path: string, actor: RestoreActor): Record | null {
  try { const record = readRecord(path); sameRequest(record, actor); return record; }
  catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return null; throw error; }
}
const live = (record: Record) => record.state === "requested" || record.state === "verified";

/** Verification in this process, for a command that holds the controller lock and serves nothing meanwhile. */
function verifyHere(source: string, directory: string): ControllerBackupManifest {
  try { return checkedHere(source, directory); }
  catch (error) { throw backupCheckUnfinished(error) ? error : new RestoreRequestError("invalid", "The copy does not pass its checks."); }
}
function checkedHere(source: string, directory: string): ControllerBackupManifest {
  const manifest = parseManifest(readBoundedJson(join(source, "manifest.json"), BACKUP_LIMITS.manifestBytes));
  validateBackupFiles(source, manifest); ensureStagingCapacity(directory, manifest);
  const preview = mkdtempSync(join(directory, ".preview-"));
  try {
    const staged = stageVerifiedBackup(source, preview, manifest); durableJson(join(preview, "manifest.json"), staged); validateBackup(preview, staged, true);
  } finally { rmSync(preview, { recursive: true, force: true }); }
  return manifest;
}

/**
 * Records the request to replace the installation. May run with an open
 * database: it never changes live files or starts processes. The copy is
 * verified before anything is written, also when a failed or interrupted
 * request is renewed under its key. A live controller passes `verify`, which
 * delegates the expensive validation to a bounded process.
 */
export async function requestControllerRestore(databasePath: string, actorId: string, value: unknown, policy: RestoreRequestPolicy,
  verify?: (source: string) => Promise<ControllerBackupManifest>): Promise<RestoreRequestStatus> {
  const input = requestInputSchema.parse(value), actor = restoreActorSchema.parse({ actorId, backupId: input.backupId, idempotencyKey: input.idempotencyKey });
  policy.authorize(actorId, input.backupId);
  const directory = requestDirectory(databasePath), path = join(directory, `${keyFor(actor)}.json`);
  const settled = () => { syncDirectory(directory); syncDirectory(dirname(directory)); };
  const known = recorded(path, actor);
  if (known && live(known)) { await policy.commit?.(); settled(); return status(known); }
  if (!known) assertRequestCapacity(directory);
  const source = resolve(policy.resolveBackup(input.backupId));
  const manifest = await (verify ? verify(source) : verifyHere(source, directory)), manifestHash = checksum(manifest);
  policy.authorize(actorId, actor.backupId);
  if (resolve(policy.resolveBackup(actor.backupId)) !== source || checksum(parseManifest(readBoundedJson(join(source, "manifest.json"), BACKUP_LIMITS.manifestBytes))) !== manifestHash) throw new RestoreRequestError("changed", "Restore source changed during validation.");
  if (known && known.manifestHash !== manifestHash) throw new RestoreRequestError("conflict", "Restore idempotency key conflicts with a different request.");
  await policy.commit?.();
  // Verification and the commit yield to other requests; look again before writing.
  const current = recorded(path, actor);
  if (current && live(current)) { settled(); return status(current); }
  const record: Record = { formatVersion: 1, operationId: randomUUID(), actor, createdAt: new Date().toISOString(), source, manifestHash, state: "requested" };
  // A retry is a new durable intent; the previous handoff cannot acknowledge it.
  if (current) { durableJson(path, { payload: record, sha256: checksum(record) }); settled(); return status(record); }
  assertRequestCapacity(directory);
  const temporary = join(directory, `.request-${record.operationId}`);
  const fd = openSync(temporary, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try { writeFileSync(fd, JSON.stringify({ payload: record, sha256: checksum(record) })); fsyncSync(fd); } finally { closeSync(fd); }
  try { linkSync(temporary, path); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
  finally { rmSync(temporary, { force: true }); settled(); }
  const accepted = readRecord(path); sameRequest(accepted, actor); return status(accepted);
}

/**
 * Explicit handoff executor. The controller must first enter maintenance, stop
 * its verified owned processes, close SQLite and release its database lock.
 * An open owner makes this call fail, never replace live data. S4 owns that UI
 * lifecycle; offline CLI already holds its controller lock without a connection.
 */
export function executeControllerRestoreRequest(databasePath: string, attachmentDirectory: string, actor: RestoreActor, policy: RestoreRequestPolicy): RestoreRequestStatus {
  restoreActorSchema.parse(actor); policy.authorize(actor.actorId, actor.backupId);
  const ownership = acquireDatabaseOwnership(databasePath);
  try {
    const path = join(requestDirectory(ownership.path), `${keyFor(actor)}.json`), record = readRecord(path); sameRequest(record, actor);
    syncDirectory(dirname(path)); syncDirectory(dirname(dirname(path)));
    if (record.state === "verified") return status(record);
    const previous = getOwnedRestoreStatus(ownership.path, record.operationId);
    if (previous?.operationId !== record.operationId) {
      if (resolve(policy.resolveBackup(actor.backupId)) !== record.source) throw new Error("Restore catalog destination changed since confirmation.");
      prepareOwnedRestore(record.source, ownership.path, attachmentDirectory, record.actor, { operationId: record.operationId, manifestHash: record.manifestHash });
      recoverOwnedRestore(ownership.path);
    } else if (previous.state !== "verified") throw new Error("Restore did not reach a verified state.");
    record.state = "verified"; durableJson(path, { payload: record, sha256: checksum(record) });
    return status(record);
  } finally { ownership.lock.release(); }
}

/** Every recorded request, bounded. `repairAlias` false inspects without completing an interrupted publication. */
function* requests(databasePath: string, repairAlias = true): Generator<{ path: string; record: Record }> {
  const directory = `${resolve(databasePath)}.restore-requests`;
  let entries;
  try { entries = opendirSync(directory); } catch (error) { if ((error as NodeJS.ErrnoException).code === "ENOENT") return; throw error; }
  let visited = 0;
  try { for (;;) {
    const entry = entries.readSync(); if (!entry) break;
    if (++visited > 1024) throw new Error("Restore request history exceeds its bound.");
    if (!/^[0-9a-f]{64}\.json$/.test(entry.name)) continue;
    const path = join(directory, entry.name); yield { path, record: readRecord(path, repairAlias) };
  } } finally { entries.closeSync(); }
}

/** The newest recorded request `matches` accepts; no database opens. The caller has authorized the read. */
export function findControllerRestoreRequest(databasePath: string, matches: (request: { operationId: string; actor: RestoreActor; source: string }) => boolean): RestoreRequestStatus | null {
  let found: Record | null = null;
  // A visible journal rename can precede a failed directory fsync. Only the
  // locked executor acknowledges completion and repairs a missing receipt.
  for (const { record } of requests(databasePath)) if (matches({ operationId: record.operationId, actor: record.actor, source: record.source }) && (!found || record.createdAt > found.createdAt)) found = record;
  return found && status(found);
}

/**
 * Under the exclusive lock: a request that was recorded, but whose
 * replacement was never prepared, ends as interrupted. Its key may be used
 * again; left as it is, it would hold back every later inspection.
 */
export function interruptUnpreparedRestoreRequests(databasePath: string): void {
  for (const { path, record } of [...requests(databasePath)]) {
    if (record.state !== "requested" || getOwnedRestoreStatus(databasePath, record.operationId)) continue;
    record.state = "interrupted"; durableJson(path, { payload: record, sha256: checksum(record) });
  }
}

/** Retention protection from durable S3b receipts, including interrupted requests. */
export function controllerRestoreBoundary(databasePath: string): { generation: string } {
  const recovery = securityRecoveryBoundary(resolve(databasePath));
  const ids: string[] = recovery ? [recovery.receipt] : [];
  for (const { record } of requests(databasePath)) ids.push(record.operationId);
  // Conservative fence includes admitted restores that subsequently failed.
  return { generation: checksum(ids.sort()) };
}

export function protectedControllerRestoreBackupIds(databasePath: string): Set<string> {
  const result = new Set<string>();
  for (const { record } of requests(databasePath)) result.add(record.actor.backupId);
  return result;
}

/** Persist a terminal handoff outcome before its single record can be replaced. */
export function finishControllerRestoreRequest(databasePath: string, actor: RestoreActor, operationId: string, state: "failed" | "interrupted"): void {
  const path = join(`${resolve(databasePath)}.restore-requests`, `${keyFor(actor)}.json`), record = readRecord(path);
  sameRequest(record, actor);
  if (record.operationId !== operationId) return; // A newer authorized retry supersedes this handoff.
  if (record.state === "verified" || record.state === state) return;
  record.state = state; durableJson(path, { payload: record, sha256: checksum(record) });
}

/** Protected recovery acknowledges actual verified moves, never token authority.
 * The permanent journal and original request/actor are preserved. */
export function acknowledgeVerifiedControllerRestoreRequest(databasePath:string,actor:RestoreActor,operationId:string):void {
  const path=join(`${resolve(databasePath)}.restore-requests`,`${keyFor(actor)}.json`),record=readRecord(path);
  sameRequest(record,actor);
  const journal=getOwnedRestoreStatus(databasePath,operationId);
  if(record.operationId!==operationId || !journal || journal.state!=="verified" || journal.operationId!==operationId
    || (journal.actor.actorId!==actor.actorId || journal.actor.backupId!==actor.backupId || journal.actor.idempotencyKey!==actor.idempotencyKey))throw new Error("Restore receipt does not match its verified move.");
  if(record.state==="verified")return;
  record.state="verified";durableJson(path,{payload:record,sha256:checksum(record)});
}

/** Offline inspection must not acknowledge or resume any admitted replacement. */
export function assertNoUnfinishedControllerRestoreRequests(databasePath: string, terminal?: { operationId: string; actor: RestoreActor } | null): void {
  for (const { record } of requests(databasePath, false)) {
    if (record.state === "requested" && !(terminal?.operationId === record.operationId && terminal.actor.actorId === record.actor.actorId && terminal.actor.backupId === record.actor.backupId && terminal.actor.idempotencyKey === record.actor.idempotencyKey)) throw new Error("Unfinished restore prevents offline inspection.");
  }
}
