import { sha256 as sha256Digest } from "@noble/hashes/sha2.js";
import { bytesToHex } from "@noble/hashes/utils.js";
import { z } from "zod";
import {
  isCanonicalKnowledgeBase64, isKnowledgeAttachmentName, KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, knowledgeAttachmentDecodedBytes,
  type KnowledgeAttachmentInput, type KnowledgeAttachmentName, type KnowledgeAttachmentRequest,
} from "@/shared/contracts/knowledge-attachment-operations";

/**
 * Whether a 200 answer of a Knowledge attachment operation (D3-2c) answers
 * the request that was sent, and the checked copy the browser client may
 * deliver. Browser-safe: it imports only shared contracts and the pure
 * JavaScript `@noble/hashes`, and never throws. It keeps nothing of the
 * answer beyond the copy it returns, except the bytes of a confirmed download
 * until `takeCheckedAttachmentBytes` takes them or the copy is collected.
 *
 * `request` is the request as `parseKnowledgeAttachment` parsed the body that
 * was sent, never the caller's object. Each answer has exactly the keys of
 * the release projection (`knowledge-attachment-projection.ts`) at every
 * level, the same field grammars, and:
 *
 * - `attachments`: at most the requested page size (default 25), unique IDs,
 *   every row of the requested project, record kind and record ID exactly; a
 *   further page follows only a full one, at the requested offset plus the
 *   page size. A relative path appears only on a memory attachment, in the
 *   store's grammar, ending in the filename.
 * - `attachment_policy`: the requested project; `remaining` and `exceeded`
 *   are exactly those its `limits`, `used` and `largestFileBytes` give.
 * - `check_attachment_batch`: a policy as above for the requested project;
 *   `replayedFiles` are keyed manifest entries in manifest order; `incoming`
 *   counts exactly the other entries and their bytes; the violations are
 *   exactly those the policy gives for them (one per oversized new file, in
 *   manifest order, then the project constraints), none when nothing is new;
 *   `accepted` holds exactly without a violation; the evidence is the one
 *   sent, and absent when none was.
 * - `attachment`: the requested attachment in the requested project, with
 *   `disposition: "attachment"`. Its `dataBase64` is canonical padded base64
 *   of exactly `size` bytes whose SHA-256 is `sha256`; an empty file (a Hub
 *   import may store one) is the empty text with the empty digest.
 * - `create_attachment`: `{ value }`, a new attachment (no relative path, at
 *   least one byte) on the requested record and project, with the filename
 *   and media type sent, the decoded size of the data sent and its SHA-256
 *   (and the declared one, when the request carried it).
 *
 * The verdict is `{ value }` with a fresh copy, or `{ fault }`:
 * `malformed_response` for an answer without the expected shape or that
 * contradicts itself (a digest that does not match the bytes, a policy whose
 * derived figures are wrong), `mismatched_response` for a well-formed answer
 * about another project, record, attachment, manifest, evidence or content.
 */

export type KnowledgeAttachmentAnswerFault = "malformed_response" | "mismatched_response";
export type KnowledgeAttachmentAnswer = { value: object } | { fault: KnowledgeAttachmentAnswerFault };

class Fault extends Error {
  constructor(readonly fault: KnowledgeAttachmentAnswerFault) { super(fault); }
}
const malformed = (): never => { throw new Fault("malformed_response"); };
const mismatched = (): never => { throw new Fault("mismatched_response"); };
const ensure = (condition: boolean): void => { if (!condition) malformed(); };
const same = (condition: boolean): void => { if (!condition) mismatched(); };

// SHA-256 and base64 -------------------------------------------------------------

/**
 * The lowercase hexadecimal SHA-256 of `bytes`, synchronous and without
 * `crypto.subtle`, which a dashboard outside a secure context (plain HTTP on
 * another host) lacks: `@noble/hashes`, plain JavaScript with no Node or
 * provider import.
 */
export function knowledgeSha256Hex(bytes: Uint8Array): string {
  return bytesToHex(sha256Digest(bytes));
}

/** RFC 4648 alphabet value of each ASCII code. */
const SEXTETS = (() => {
  const table = new Uint8Array(128);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let index = 0; index < alphabet.length; index++) table[alphabet.charCodeAt(index)] = index;
  return table;
})();

/**
 * The bytes of base64 that `isCanonicalKnowledgeBase64` accepts (or the empty
 * text), by one linear pass; `null` for any other text.
 */
export function decodeKnowledgeBase64(value: string): Uint8Array<ArrayBuffer> | null {
  if (value === "") return new Uint8Array(0);
  if (!isCanonicalKnowledgeBase64(value)) return null;
  const size = knowledgeAttachmentDecodedBytes(value);
  const bytes = new Uint8Array(size);
  let at = 0;
  for (let index = 0; index < value.length; index += 4) {
    const third = value.charCodeAt(index + 2), fourth = value.charCodeAt(index + 3);
    // Padding stands for zero bits; the canonical check has already refused any other character.
    const quantum = (SEXTETS[value.charCodeAt(index)]! << 18) | (SEXTETS[value.charCodeAt(index + 1)]! << 12)
      | ((third === 0x3d ? 0 : SEXTETS[third]!) << 6) | (fourth === 0x3d ? 0 : SEXTETS[fourth]!);
    bytes[at++] = quantum >>> 16;
    if (at < size) bytes[at++] = (quantum >>> 8) & 0xff;
    if (at < size) bytes[at++] = quantum & 0xff;
  }
  return bytes;
}

// Shapes -------------------------------------------------------------------------

/** Supported policy ceilings, as the controller's (`attachmentLimits`). */
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PROJECT_BYTES = 1024 * 1024 * 1024;
const MAX_PROJECT_FILES = 10_000;
/** The page bound of every listing. */
const MAX_PAGE_SIZE = 100;
const DEFAULT_PAGE_SIZE = 25;
const RELATIVE_PATH_LENGTH = 4096;

const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const wellFormed = (value: string) => !ILL_FORMED.test(value);
const recordId = z.string().min(1).max(160).refine(wellFormed);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const time = z.string().min(1).max(64).refine(wellFormed);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const recordKind = z.enum(["thread", "reply", "task", "memory"]);
const mediaType = z.string().min(1).max(255).refine(wellFormed);
const storedFilename = z.string().min(1).max(255).refine(wellFormed);
const uploadFilename = storedFilename.refine(value => value !== "." && value !== ".." && !/[/\\\u0000-\u001f\u007f]/.test(value));
const relativePath = z.string().min(1).max(RELATIVE_PATH_LENGTH).refine(value => wellFormed(value)
  && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && !/[\\\u0000-\u001f]/.test(part)));

const attachmentCore = {
  id: recordId, projectId: z.string(), recordKind, recordId, filename: storedFilename, mediaType,
  size: count, sha256, createdBy: recordId, createdAt: time,
};
const readAttachment = z.strictObject({ ...attachmentCore, relativePath: relativePath.optional() }).refine(value => value.relativePath === undefined
  || (value.recordKind === "memory" && value.relativePath.split("/").at(-1) === value.filename));
const writtenAttachment = z.strictObject({ ...attachmentCore, filename: uploadFilename, size: count.min(1) });
type ReadAttachment = z.output<typeof readAttachment>;

const usage = z.strictObject({ bytes: count, files: count });
const limits = z.strictObject({
  fileBytes: z.number().int().min(1).max(MAX_FILE_BYTES),
  projectBytes: z.number().int().min(1).max(MAX_PROJECT_BYTES),
  projectFiles: z.number().int().min(1).max(MAX_PROJECT_FILES),
}).refine(value => value.fileBytes <= value.projectBytes);
const violation = z.strictObject({
  constraint: z.enum(["fileBytes", "projectBytes", "projectFiles"]), unit: z.enum(["bytes", "records"]),
  used: count, limit: count, incoming: count, remaining: count, filename: uploadFilename.optional(),
});
type Limits = z.output<typeof limits>;
type Usage = z.output<typeof usage>;
type Violation = z.output<typeof violation>;
const policy = z.strictObject({
  projectId: z.string(), limits, used: usage, largestFileBytes: count, remaining: usage,
  exceeded: z.array(violation).max(3), accounting: z.literal("logical_attachment_records"), physicalDiskUsage: z.null(),
});
type Policy = z.output<typeof policy>;
const evidence = z.strictObject({
  setId: z.string(), taskId: z.string(), commit: z.string(), command: z.string(),
  result: z.enum(["passed", "failed", "interrupted", "inconclusive"]), executedAt: z.string(), scope: z.string(),
});
const preflight = z.strictObject({
  policy, accepted: z.boolean(), incoming: usage,
  violations: z.array(violation).max(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES + 2),
  replayedFiles: z.array(uploadFilename).max(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES),
  reservesCapacity: z.literal(false), atomicUpload: z.literal(false), evidence: evidence.optional(),
});
const page = z.strictObject({ items: z.array(readAttachment).max(MAX_PAGE_SIZE), nextOffset: count.nullable() });
const download = z.strictObject({ attachment: readAttachment, dataBase64: z.string(), disposition: z.literal("attachment") });
const created = z.strictObject({ value: writtenAttachment });

function shaped<S extends z.ZodType>(schema: S, value: unknown): z.output<S> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) malformed();
  return parsed.data as z.output<S>;
}

/** The keys of a JSON object that hold a value: an `undefined` field is an absent one. */
const present = (value: object) => Object.keys(value).filter(key => (value as Record<string, unknown>)[key] !== undefined);

/** Equal JSON values, key order ignored. */
function equalValues(left: unknown, right: unknown): boolean {
  if (left === right) return true;
  if (typeof left !== "object" || typeof right !== "object" || left === null || right === null) return false;
  if (Array.isArray(left) || Array.isArray(right)) {
    return Array.isArray(left) && Array.isArray(right) && left.length === right.length && left.every((item, index) => equalValues(item, right[index]));
  }
  const keys = present(left);
  return keys.length === present(right).length
    && keys.every(key => equalValues((left as Record<string, unknown>)[key], (right as Record<string, unknown>)[key]));
}

// Derived facts --------------------------------------------------------------------

/** The project violations of `used` plus `incoming`, as the controller lists them. */
function projectViolations(bounds: Limits, used: Usage, incoming: Usage): Violation[] {
  const result: Violation[] = [];
  for (const [constraint, key, unit] of [["projectBytes", "bytes", "bytes"], ["projectFiles", "files", "records"]] as const) {
    const limit = bounds[constraint];
    if (used[key] + incoming[key] > limit) result.push({ constraint, unit, used: used[key], limit, incoming: incoming[key], remaining: Math.max(0, limit - used[key]) });
  }
  return result;
}

function checkPolicy(value: Policy, projectId: string): void {
  const { limits: bounds, used, largestFileBytes } = value;
  ensure(largestFileBytes <= used.bytes && (used.files > 0 || used.bytes === 0));
  ensure(value.remaining.bytes === Math.max(0, bounds.projectBytes - used.bytes) && value.remaining.files === Math.max(0, bounds.projectFiles - used.files));
  const expected = projectViolations(bounds, used, { bytes: 0, files: 0 });
  if (largestFileBytes > bounds.fileBytes) expected.push({ constraint: "fileBytes", unit: "bytes", used: largestFileBytes, limit: bounds.fileBytes, incoming: 0, remaining: 0 });
  ensure(equalValues(value.exceeded, expected));
  same(value.projectId === projectId);
}

/** The stored bytes, when `dataBase64` is canonical base64 (or the empty text) of `size` bytes with digest `sha256`; otherwise `null`. */
function checkedContent(dataBase64: string, attachment: ReadAttachment): Uint8Array<ArrayBuffer> | null {
  if (attachment.size === 0 ? dataBase64 !== "" : knowledgeAttachmentDecodedBytes(dataBase64) !== attachment.size) return null;
  const bytes = decodeKnowledgeBase64(dataBase64);
  return bytes !== null && bytes.byteLength === attachment.size && knowledgeSha256Hex(bytes) === attachment.sha256 ? bytes : null;
}

// Checked download bytes -------------------------------------------------------------

/** The fields of a download's `attachment` its bytes were checked with. */
const CHECKED_FIELDS = ["id", "projectId", "recordKind", "recordId", "size", "sha256"] as const;
type CheckedFields = Pick<ReadAttachment, (typeof CHECKED_FIELDS)[number]>;
interface CheckedDownload { bytes: Uint8Array<ArrayBuffer>; dataBase64: string; attachment: object; fields: CheckedFields }

/**
 * The bytes of each confirmed download, keyed by the exact copy delivered,
 * so a view need not decode up to 10 MiB a second time. Weak keys bound an
 * entry by its copy's lifetime; `takeCheckedAttachmentBytes` ends it sooner.
 */
const checkedDownloads = new WeakMap<object, CheckedDownload>();

/**
 * The bytes `knowledgeAttachmentAnswer` decoded and hashed when it confirmed
 * `download`, the very copy it delivered, at most once: the first call
 * removes them, so no two readers share one buffer. `null` for any other
 * object, after the first call, and for a copy whose `dataBase64` or
 * `attachment` object was replaced, or whose attachment ID, project, record
 * kind, record, size or digest changed since; the caller then decodes the
 * text it holds. An empty file gives zero bytes.
 */
export function takeCheckedAttachmentBytes(download: unknown): Uint8Array<ArrayBuffer> | null {
  if (typeof download !== "object" || download === null) return null;
  const entry = checkedDownloads.get(download);
  if (entry === undefined) return null;
  checkedDownloads.delete(download);
  const { attachment, dataBase64 } = download as { attachment?: unknown; dataBase64?: unknown };
  if (attachment !== entry.attachment || dataBase64 !== entry.dataBase64) return null;
  const current = attachment as Record<string, unknown>;
  return CHECKED_FIELDS.every(key => current[key] === entry.fields[key]) ? entry.bytes : null;
}

// Checks ----------------------------------------------------------------------------

type Request<N extends KnowledgeAttachmentName> = KnowledgeAttachmentInput<N>;

function listing(answer: unknown, request: Request<"attachments">): object {
  const value = shaped(page, answer);
  const limit = request.limit ?? DEFAULT_PAGE_SIZE, offset = request.offset ?? 0;
  ensure(value.items.length <= limit);
  const ids = new Set<string>();
  for (const item of value.items) {
    ensure(!ids.has(item.id));
    ids.add(item.id);
    same(item.projectId === request.projectId && item.recordKind === request.recordKind && item.recordId === request.recordId);
  }
  ensure(value.nextOffset === null || (value.items.length === limit && value.nextOffset === offset + limit));
  return value;
}

function attachmentPolicy(answer: unknown, request: Request<"attachment_policy">): object {
  const value = shaped(policy, answer);
  checkPolicy(value, request.projectId);
  return value;
}

function batch(answer: unknown, request: Request<"check_attachment_batch">): object {
  const value = shaped(preflight, answer);
  checkPolicy(value.policy, request.projectId);
  const { limits: bounds, used } = value.policy;
  ensure(value.accepted === (value.violations.length === 0));
  // Replayed entries are keyed entries, in manifest order; every other entry is incoming.
  const pending: { filename: string; size: number }[] = [];
  let replayed = 0, bytes = 0;
  for (const file of request.files) {
    if (replayed < value.replayedFiles.length && value.replayedFiles[replayed] === file.filename) {
      same(file.idempotencyKey !== undefined);
      replayed++;
      continue;
    }
    pending.push(file);
    bytes += file.size;
  }
  same(replayed === value.replayedFiles.length);
  same(value.incoming.files === pending.length && value.incoming.bytes === bytes);
  const expected: Violation[] = [];
  if (pending.length) {
    for (const file of pending) if (file.size > bounds.fileBytes) {
      expected.push({ constraint: "fileBytes", unit: "bytes", used: 0, limit: bounds.fileBytes, incoming: file.size, remaining: bounds.fileBytes, filename: file.filename });
    }
    expected.push(...projectViolations(bounds, used, value.incoming));
  }
  same(equalValues(value.violations, expected));
  same(request.evidence === undefined ? value.evidence === undefined : value.evidence !== undefined && equalValues(value.evidence, request.evidence));
  return value;
}

function downloaded(answer: unknown, request: Request<"attachment">): object {
  const value = shaped(download, answer);
  const { attachment, dataBase64 } = value;
  same(attachment.projectId === request.projectId && attachment.id === request.attachmentId);
  const bytes = checkedContent(dataBase64, attachment);
  if (bytes === null) return malformed();
  const fields: CheckedFields = {
    id: attachment.id, projectId: attachment.projectId, recordKind: attachment.recordKind, recordId: attachment.recordId,
    size: attachment.size, sha256: attachment.sha256,
  };
  checkedDownloads.set(value, { bytes, dataBase64, attachment, fields });
  return value;
}

function upload(answer: unknown, request: Request<"create_attachment">): object {
  const value = shaped(created, answer);
  const stored = value.value;
  same(stored.projectId === request.projectId && stored.recordKind === request.recordKind && stored.recordId === request.recordId);
  same(stored.filename === request.filename && stored.mediaType === request.mediaType);
  same(stored.size === knowledgeAttachmentDecodedBytes(request.dataBase64));
  if (request.sha256 !== undefined) same(stored.sha256 === request.sha256);
  const bytes = decodeKnowledgeBase64(request.dataBase64);
  same(bytes !== null && stored.sha256 === knowledgeSha256Hex(bytes));
  return value;
}

/**
 * The verdict on `answer`, the parsed JSON of a 200 answer to `request` (see
 * the module comment). An operation outside the five is never confirmed.
 */
export function knowledgeAttachmentAnswer(request: KnowledgeAttachmentRequest, answer: unknown): KnowledgeAttachmentAnswer {
  try {
    if (typeof request !== "object" || request === null || !isKnowledgeAttachmentName(request.operation)) return { fault: "malformed_response" };
    switch (request.operation) {
      case "attachments": return { value: listing(answer, request.input) };
      case "attachment_policy": return { value: attachmentPolicy(answer, request.input) };
      case "check_attachment_batch": return { value: batch(answer, request.input) };
      case "attachment": return { value: downloaded(answer, request.input) };
      case "create_attachment": return { value: upload(answer, request.input) };
      default: return { fault: "malformed_response" };
    }
  } catch (error) {
    return { fault: error instanceof Fault ? error.fault : "malformed_response" };
  }
}
