import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";

import { InvalidAttachmentObject, readableAttachmentObjectPath } from "@/server/attachment-objects";
import { isCanonicalKnowledgeBase64, knowledgeAttachmentDecodedBytes, type KnowledgeAttachmentRequest } from "@/shared/contracts/knowledge-attachment-operations";
import type {
  KnowledgeAttachment,
  KnowledgeAttachmentLimits,
  KnowledgeAttachmentManifestEntry,
  KnowledgeAttachmentPolicy,
  KnowledgeAttachmentPreflight,
  KnowledgeAttachmentRecordKind,
  KnowledgeQuotaUsage,
} from "@/shared/contracts/knowledge-attachments";

import { assertAttachmentCapacity, attachmentLimits, attachmentViolations, validateAttachmentFilename } from "./attachment-policy";
import type { KnowledgeMutationResult, KnowledgeOperationsMutationContext, KnowledgePage, KnowledgeStore } from "./contracts";
import { publishKnowledgeAttachment } from "./durable-attachments";
import { KnowledgeError } from "./knowledge-error";

/**
 * Knowledge attachment operations for the shared operations runner (D3-2c):
 * rows 7.33–7.37 of the dispositions (`attachments`, `attachment_policy`,
 * `check_attachment_batch`, `attachment`, `create_attachment`).
 *
 * Production runs only these operations. They keep the top-level DTOs and
 * invariants of the retired `KnowledgeAttachmentService`, which now survives
 * only as the test fixture `./legacy-attachment-fixture` that suites compare
 * against, but no authorization, legacy idempotency (`knowledge_idempotency`
 * is never read or written) or change notification: the runner authorized
 * the project, owns retention, replay and notifications, and lends its
 * retained results through `scope.retry`.
 *
 * An upload validates the author, the active project, the target, the
 * filename and media type, the canonical base64 payload, every limit (from
 * the decoded size, before decoding), the hash, and the generated ID and
 * time before any filesystem write. It then publishes the content-addressed
 * object, calls `scope.recheck` and checks the project, target and capacity
 * again, declares the commit point with `scope.commit({ value })` and makes
 * one store call with an operations context. Inside that metadata transaction
 * the admission callback calls `scope.recheck` and repeats the same three
 * checks against the current rows. A published object is immutable and is
 * never removed, also when a later step refuses (see `publishAttachmentObject`).
 *
 * Reads only observe storage: a download never creates, narrows or syncs a
 * directory, so the runner may repeat it (read and release) without effects.
 *
 * Three refusals are a {@link KnowledgeAttachmentFault}, not a
 * `KnowledgeError`, so that the bootstrap ports can answer each with its own
 * fixed public reason: an archived project (`project_archived`, at every
 * check of the batch check and the upload, the late ones after publication
 * and inside the metadata transaction included), an unsafe object path or
 * directory mode on a download (`storage_unsafe`) and a missing or damaged
 * object or invalid stored metadata on a download (`integrity`).
 */

/** The discriminant of a {@link KnowledgeAttachmentFault}. */
export type KnowledgeAttachmentFaultKind = "project_archived" | "storage_unsafe" | "integrity";

/** One fixed message per kind; none names a path, a digest or a record. */
const FAULT_MESSAGES: Readonly<Record<KnowledgeAttachmentFaultKind, string>> = Object.freeze({
  project_archived: "Projekt wiedzy jest zarchiwizowany.",
  storage_unsafe: "Unsafe attachment object path.",
  integrity: "Attachment integrity check failed.",
});

/**
 * A typed refusal of the attachment operations, discriminated by its own
 * read-only `kind`. Its message is fixed per kind and it carries no cause,
 * path or details. An unknown kind is a programming error (`TypeError`).
 */
export class KnowledgeAttachmentFault extends Error {
  declare readonly kind: KnowledgeAttachmentFaultKind;

  constructor(kind: KnowledgeAttachmentFaultKind) {
    if (typeof kind !== "string" || !Object.prototype.hasOwnProperty.call(FAULT_MESSAGES, kind)) throw new TypeError("Unknown Knowledge attachment fault.");
    super(FAULT_MESSAGES[kind]);
    this.name = "KnowledgeAttachmentFault";
    // An own, non-writable data property: the ports read it as such and nothing can change it later.
    Object.defineProperty(this, "kind", { value: kind, enumerable: true, writable: false, configurable: false });
  }
}

/** What the operations runner lends one Knowledge attachment call. */
export interface KnowledgeAttachmentScope {
  /** The phase clock as an ISO-8601 string; used for `createdAt`. */
  readonly now: string;
  /** A new record ID (`randomUUID` in production). */
  id(): string;
  /** The verified author, recorded verbatim as `createdBy`. Required by `create_attachment`. */
  readonly actor?: KnowledgeOperationsMutationContext["actor"];
  /**
   * Declares the commit point with the complete candidate result (`{ value }`),
   * once, after every validation, the object publication and the capacity
   * recheck, immediately before the single store write. Reads never call it.
   */
  commit(candidate: object): void;
  /**
   * Re-evaluates the caller's current authority, synchronously. Called after
   * the object is published and again inside the metadata transaction; it
   * throws to refuse.
   */
  recheck(): void;
  /**
   * The attachment a committed `create_attachment` of the same principal
   * retained under this idempotency key, or `null`. Preflight uses it to
   * exclude a verified retry from incoming usage.
   */
  retry(key: string): KnowledgeAttachment | null;
}

type Operation = KnowledgeAttachmentRequest["operation"];
type Request<K extends Operation> = Extract<KnowledgeAttachmentRequest, { operation: K }>;
type Input<K extends Operation> = Request<K>["input"];

/** The record ID grammar of `@/shared/contracts/operations`, as the content operations. */
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const SHA256 = /^[a-f0-9]{64}$/;
/** The runner's idempotency key grammar. */
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;
/** The largest supported `fileBytes` policy: no download allocates more, whatever a row claims. */
const DOWNLOAD_BYTES = 10 * 1024 * 1024;
const MANIFEST_FILES = 10_000;
const MEDIA_TYPE_CHARACTERS = 255;

export function runKnowledgeAttachment(store: KnowledgeStore, objectDirectory: string, limits: KnowledgeAttachmentLimits,
  request: KnowledgeAttachmentRequest, scope: KnowledgeAttachmentScope): object {
  const policyLimits = installedLimits(limits);
  switch (request.operation) {
    case "attachments": return list(store, request.input);
    case "attachment_policy": return policy(store, policyLimits, request.input.projectId);
    case "check_attachment_batch": return checkBatch(store, policyLimits, request.input, scope);
    case "attachment": return download(store, objectDirectory, request.input);
    case "create_attachment": return upload(store, objectDirectory, policyLimits, request.input, scope);
    default: {
      const unhandled: never = request;
      void unhandled;
      throw new KnowledgeError("invalid_request", "Invalid knowledge operation.");
    }
  }
}

// Reads ----------------------------------------------------------------------

/** Readable on an archived project; a missing target is an empty page, as the legacy list. */
function list(store: KnowledgeStore, input: Input<"attachments">): KnowledgePage<KnowledgeAttachment> {
  const limit = input.limit ?? 25, offset = input.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new KnowledgeError("invalid_request", "Limit musi wynosić od 1 do 100.");
  if (!Number.isInteger(offset) || offset < 0) throw new KnowledgeError("invalid_request", "Offset musi być nieujemny.");
  const page = store.listAttachments(input.projectId, input.recordKind, input.recordId, limit, offset);
  return { items: page.items, nextOffset: page.nextOffset };
}

/** Readable on an archived project and above policy; the same DTO as `KnowledgeAttachmentService.policy`. */
function policy(store: KnowledgeStore, limits: KnowledgeAttachmentLimits, projectId: string): KnowledgeAttachmentPolicy {
  const used = usage(store, projectId), largestFileBytes = store.attachmentLargestFileForProject(projectId);
  return { projectId, limits: { ...limits }, used, largestFileBytes,
    remaining: { bytes: Math.max(0, limits.projectBytes - used.bytes), files: Math.max(0, limits.projectFiles - used.files) },
    exceeded: [...attachmentViolations(limits, used, { bytes: 0, files: 0 }), ...(largestFileBytes > limits.fileBytes ? [{ constraint: "fileBytes" as const, unit: "bytes" as const, used: largestFileBytes, limit: limits.fileBytes, incoming: 0, remaining: 0 }] : [])],
    accounting: "logical_attachment_records", physicalDiskUsage: null };
}

/**
 * Whole-set admission without a reservation. A keyed entry whose retained
 * upload the runner confirms (`scope.retry`) is excluded from incoming usage
 * after every field matches: a changed project, target, filename, media type
 * or hash is an `idempotency_conflict`, a changed size `invalid_request`. An
 * entirely confirmed set is accepted even above the current policy. Writes are
 * refused on an archived project, so preflight is too.
 */
function checkBatch(store: KnowledgeStore, limits: KnowledgeAttachmentLimits, input: Input<"check_attachment_batch">,
  scope: KnowledgeAttachmentScope): KnowledgeAttachmentPreflight {
  const { projectId, recordKind, recordId } = input;
  requireActiveProject(store, projectId);
  requireTarget(store, projectId, recordKind, recordId);
  const files: ReadonlyArray<KnowledgeAttachmentManifestEntry> = input.files;
  if (!Array.isArray(files) || !files.length || files.length > MANIFEST_FILES) throw new KnowledgeError("invalid_request", "Manifest must contain 1–10000 files.");
  const evidence = input.evidence;
  if (evidence && (recordKind !== "task" || evidence.taskId !== recordId)) throw new KnowledgeError("invalid_request", "Evidence must target its declared task.");
  const incoming = { bytes: 0, files: 0 }, replayedFiles: string[] = [], pending: KnowledgeAttachmentManifestEntry[] = [];
  const names = new Set<string>(), keys = new Set<string>();
  for (const file of files) {
    validateAttachmentFilename(file.filename);
    if (names.has(file.filename) || !Number.isSafeInteger(file.size) || file.size < 1 || typeof file.sha256 !== "string" || !SHA256.test(file.sha256))
      throw new KnowledgeError("invalid_request", "Manifest needs unique filenames, positive decoded byte sizes and lowercase SHA-256 hashes.");
    names.add(file.filename);
    if (file.idempotencyKey !== undefined) {
      if (!validKey(file.idempotencyKey) || !validMediaType(file.mediaType) || keys.has(file.idempotencyKey))
        throw new KnowledgeError("invalid_request", "Retry manifest keys must be unique and include mediaType.");
      keys.add(file.idempotencyKey);
      const committed = retained(scope.retry(file.idempotencyKey));
      if (committed) {
        if (committed.projectId !== projectId || committed.recordKind !== recordKind || committed.recordId !== recordId ||
            committed.filename !== file.filename || committed.mediaType !== file.mediaType || committed.sha256 !== file.sha256)
          throw new KnowledgeError("idempotency_conflict", "Idempotency key was already used for a different attachment.");
        if (committed.size !== file.size) throw new KnowledgeError("invalid_request", "Retry manifest size does not match committed content.");
        replayedFiles.push(file.filename);
        continue;
      }
    }
    incoming.bytes += file.size; incoming.files++; pending.push(file);
    if (!Number.isSafeInteger(incoming.bytes)) throw new KnowledgeError("invalid_request", "Manifest byte total is not a safe integer.");
  }
  const current = policy(store, limits, projectId);
  // Confirmed retries add no records; existing overages remain visible in policy.exceeded.
  const violations = incoming.files ? attachmentViolations(limits, current.used, incoming, pending) : [];
  return { policy: current, incoming, violations, accepted: violations.length === 0, replayedFiles, reservesCapacity: false, atomicUpload: false, ...(evidence ? { evidence } : {}) };
}

/**
 * Readable on an archived project and above policy. The object must be a
 * regular file reached without a symbolic link, of exactly the recorded size
 * (0 to 10 MiB, checked before any allocation; Hub import stores zero-byte
 * files) and hash; it is read with bounded reads from one descriptor that is
 * the inode checked.
 *
 * The lookup changes nothing on disk (`readableAttachmentObjectPath`). An
 * object root or shard that is group- or other-writable, as older releases
 * left it under umask 002, or a symbolic link or non-file in the path, is the
 * `storage_unsafe` fault and keeps its mode, while a publication or a backup
 * narrows the same owned directory to 0700. A missing root, shard or object,
 * content that differs from the recorded size or hash, and an invalid stored
 * hash or size are the `integrity` fault; nothing is created.
 */
function download(store: KnowledgeStore, objectDirectory: string, input: Input<"attachment">) {
  const attachment = store.getAttachment(input.projectId, input.attachmentId);
  if (!attachment) throw new KnowledgeError("not_found", "Attachment not found.");
  const data = readObject(objectDirectory, attachment);
  return { attachment, disposition: "attachment" as const, dataBase64: data.toString("base64") };
}

// Writes ---------------------------------------------------------------------

function upload(store: KnowledgeStore, objectDirectory: string, limits: KnowledgeAttachmentLimits, input: Input<"create_attachment">,
  scope: KnowledgeAttachmentScope): { value: KnowledgeAttachment } {
  const actor = author(scope);
  const { projectId, recordKind, recordId } = input;
  requireActiveProject(store, projectId);
  requireTarget(store, projectId, recordKind, recordId);
  validateAttachmentFilename(input.filename);
  if (!validMediaType(input.mediaType)) throw new KnowledgeError("invalid_request", "Attachment mediaType must have 1–255 characters.");
  const size = canonicalSize(input.dataBase64);
  const capacity = () => assertAttachmentCapacity(limits, usage(store, projectId), { bytes: size, files: 1 }, [{ filename: input.filename, size }]);
  // Every limit before decoding: no allocation above the file limit, and no filesystem write before admission.
  capacity();
  const data = Buffer.from(input.dataBase64, "base64");
  if (data.byteLength !== size) throw new KnowledgeError("invalid_request", "Attachment requires canonical padded base64.");
  const sha256 = createHash("sha256").update(data).digest("hex");
  if (input.sha256 !== undefined && input.sha256 !== sha256) throw new KnowledgeError("invalid_request", "Attachment hash does not match its content.");
  const attachment: KnowledgeAttachment = { id: newId(scope), projectId, recordKind, recordId, filename: input.filename,
    mediaType: input.mediaType, size, sha256, createdBy: actor.principalId, createdAt: timestamp(scope) };
  const admit = () => {
    requireActiveProject(store, projectId);
    requireTarget(store, projectId, recordKind, recordId);
    capacity();
  };
  publishKnowledgeAttachment(objectDirectory, { sha256, size: attachment.size }, data);
  scope.recheck();
  admit();
  scope.commit({ value: attachment });
  return written(store.saveAttachment(attachment, { via: "operations", projectId, actor }, () => { scope.recheck(); admit(); }));
}

// Invariants -----------------------------------------------------------------

function installedLimits(limits: KnowledgeAttachmentLimits): KnowledgeAttachmentLimits {
  try { return attachmentLimits(limits); } catch { throw new TypeError("Invalid Knowledge attachment limits."); }
}

function usage(store: KnowledgeStore, projectId: string): KnowledgeQuotaUsage {
  return { bytes: store.attachmentBytesForProject(projectId), files: store.attachmentCountForProject(projectId) };
}

/**
 * An archived project is the `project_archived` fault wherever it is met: the
 * operation refuses it first, so through the operations surface only a late
 * archival (after publication or inside the metadata transaction) reaches it.
 * Any other non-active state stays the earlier `invalid_request`.
 */
function requireActiveProject(store: KnowledgeStore, projectId: string): void {
  const status = store.getKnowledgeProject(projectId)?.status;
  if (status === "archived") throw new KnowledgeAttachmentFault("project_archived");
  if (status !== "active") throw new KnowledgeError("invalid_request", "Projekt wiedzy jest zarchiwizowany.");
}

function requireTarget(store: KnowledgeStore, projectId: string, recordKind: KnowledgeAttachmentRecordKind, recordId: string): void {
  if (!store.attachmentTargetExists(projectId, recordKind, recordId)) throw new KnowledgeError("not_found", "Attachment target not found.");
}

/** The scope's verified author, copied; a write without one is a wiring fault, never a client error. */
function author(scope: KnowledgeAttachmentScope): KnowledgeOperationsMutationContext["actor"] {
  const actor = scope.actor;
  if (!actor || typeof actor.principalId !== "string" || !actor.principalId || typeof actor.authenticationMethod !== "string" || !actor.authenticationMethod) {
    throw new TypeError("A Knowledge write requires a verified author.");
  }
  return { principalId: actor.principalId, authenticationMethod: actor.authenticationMethod };
}

/** The phase clock, normalized as the content operations; an unusable time throws before any write. */
function timestamp(scope: KnowledgeAttachmentScope): string {
  return new Date(scope.now).toISOString();
}

function newId(scope: KnowledgeAttachmentScope): string {
  const id: unknown = scope.id();
  if (typeof id !== "string" || !RECORD_ID.test(id)) throw new TypeError("Invalid generated Knowledge record ID.");
  return id;
}

/** The store's answer without `replayed`; an operations context is never a replay. */
function written<T>(result: KnowledgeMutationResult<T>): { value: T } {
  if (result.replayed !== false) throw new TypeError("Unexpected Knowledge replay on the operations path.");
  return { value: result.value };
}

function validMediaType(value: unknown): value is string {
  return typeof value === "string" && value.length >= 1 && value.length <= MEDIA_TYPE_CHARACTERS;
}

function validKey(value: unknown): value is string {
  return typeof value === "string" && IDEMPOTENCY_KEY.test(value);
}

/**
 * The decoded size of canonical padded base64, by the contract's linear scan
 * (no data URL, whitespace, missing padding or non-zero trailing bits). A new
 * upload is never empty; existing zero-byte objects stay readable.
 */
function canonicalSize(value: unknown): number {
  if (value === "") throw new KnowledgeError("invalid_request", "Attachment payload must not be empty.");
  if (typeof value !== "string" || !isCanonicalKnowledgeBase64(value)) throw new KnowledgeError("invalid_request", "Attachment requires canonical padded base64.");
  return knowledgeAttachmentDecodedBytes(value);
}

/** The runner's retained attachment, checked for shape; a malformed one is a wiring fault. */
function retained(found: unknown): KnowledgeAttachment | null {
  if (found === null) return null;
  const value = found as Partial<KnowledgeAttachment> | undefined;
  if (!value || typeof value !== "object" || typeof value.projectId !== "string" || typeof value.recordKind !== "string" ||
      typeof value.recordId !== "string" || typeof value.filename !== "string" || typeof value.mediaType !== "string" ||
      typeof value.sha256 !== "string" || !Number.isSafeInteger(value.size))
    throw new TypeError("Invalid retained Knowledge attachment.");
  return value as KnowledgeAttachment;
}

const unsafe = () => new KnowledgeAttachmentFault("storage_unsafe");
const corrupt = () => new KnowledgeAttachmentFault("integrity");

function readObject(objectDirectory: string, attachment: KnowledgeAttachment): Buffer {
  const { sha256, size } = attachment;
  if (typeof sha256 !== "string" || !SHA256.test(sha256)) throw corrupt();
  // Zero-byte objects are valid on reads: Hub import stores them; only new uploads are non-empty.
  if (!Number.isSafeInteger(size) || size < 0 || size > DOWNLOAD_BYTES) throw corrupt();
  let path: string;
  try { path = readableAttachmentObjectPath(objectDirectory, { sha256, size }); } catch (error) {
    if (error instanceof InvalidAttachmentObject) throw unsafe();
    if (missing(error)) throw corrupt();
    throw error;
  }
  let info;
  try { info = lstatSync(path); } catch (error) { if (missing(error)) throw corrupt(); throw error; }
  if (info.isSymbolicLink() || !info.isFile()) throw unsafe();
  if (info.size !== size) throw corrupt();
  let descriptor: number;
  try { descriptor = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK); } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ELOOP") throw unsafe();
    if (missing(error)) throw corrupt();
    throw error;
  }
  try {
    const opened = fstatSync(descriptor);
    if (!opened.isFile() || opened.dev !== info.dev || opened.ino !== info.ino) throw unsafe();
    if (opened.size !== size) throw corrupt();
    const data = Buffer.alloc(size);
    let position = 0;
    while (position < size) {
      const count = readSync(descriptor, data, position, size - position, position);
      if (!count) throw corrupt();
      position += count;
    }
    if (readSync(descriptor, Buffer.alloc(1), 0, 1, position) !== 0) throw corrupt();
    if (createHash("sha256").update(data).digest("hex") !== sha256) throw corrupt();
    return data;
  } finally { closeSync(descriptor); }
}

function missing(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | null)?.code;
  return code === "ENOENT" || code === "ENOTDIR";
}
