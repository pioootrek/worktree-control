import { z } from "zod";
import {
  isCanonicalKnowledgeBase64, isKnowledgeAttachmentName, KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, knowledgeAttachmentDecodedBytes,
  type KnowledgeAttachmentInput, type KnowledgeAttachmentName, type KnowledgeAttachmentRequest,
} from "@/shared/contracts/knowledge-attachment-operations";

/**
 * Whether a 200 answer of a Knowledge attachment operation (D3-2c) answers
 * the request that was sent, and the checked copy the browser client may
 * deliver. Browser-safe: it imports only shared contracts, never throws, and
 * keeps nothing of the answer beyond the copy it returns.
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

/** Round constants of FIPS 180-4, section 4.2.2. */
const ROUNDS = Int32Array.from([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);
const INITIAL = [0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19];

/** One 64-byte block of `data` at `offset` into `state`. */
function compress(state: Int32Array, words: Int32Array, data: Uint8Array, offset: number): void {
  for (let index = 0; index < 16; index++) {
    const at = offset + index * 4;
    words[index] = (data[at]! << 24) | (data[at + 1]! << 16) | (data[at + 2]! << 8) | data[at + 3]!;
  }
  for (let index = 16; index < 64; index++) {
    const low = words[index - 15]!, high = words[index - 2]!;
    const s0 = ((low >>> 7) | (low << 25)) ^ ((low >>> 18) | (low << 14)) ^ (low >>> 3);
    const s1 = ((high >>> 17) | (high << 15)) ^ ((high >>> 19) | (high << 13)) ^ (high >>> 10);
    words[index] = (words[index - 16]! + s0 + words[index - 7]! + s1) | 0;
  }
  let a = state[0]!, b = state[1]!, c = state[2]!, d = state[3]!, e = state[4]!, f = state[5]!, g = state[6]!, h = state[7]!;
  for (let index = 0; index < 64; index++) {
    const s1 = ((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7));
    const t1 = (h + s1 + ((e & f) ^ (~e & g)) + ROUNDS[index]! + words[index]!) | 0;
    const s0 = ((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10));
    const t2 = (s0 + ((a & b) ^ (a & c) ^ (b & c))) | 0;
    h = g; g = f; f = e; e = (d + t1) | 0; d = c; c = b; b = a; a = (t1 + t2) | 0;
  }
  state[0] = (state[0]! + a) | 0; state[1] = (state[1]! + b) | 0; state[2] = (state[2]! + c) | 0; state[3] = (state[3]! + d) | 0;
  state[4] = (state[4]! + e) | 0; state[5] = (state[5]! + f) | 0; state[6] = (state[6]! + g) | 0; state[7] = (state[7]! + h) | 0;
}

/**
 * The lowercase hexadecimal SHA-256 of `bytes` (FIPS 180-4), synchronous and
 * without `crypto.subtle`, which a dashboard outside a secure context lacks.
 */
export function knowledgeSha256Hex(bytes: Uint8Array): string {
  const state = Int32Array.from(INITIAL);
  const words = new Int32Array(64);
  const length = bytes.byteLength;
  const whole = length - (length % 64);
  for (let offset = 0; offset < whole; offset += 64) compress(state, words, bytes, offset);
  const rest = length - whole;
  const tail = new Uint8Array(rest < 56 ? 64 : 128);
  tail.set(bytes.subarray(whole));
  tail[rest] = 0x80;
  // The message length in bits, big-endian in the last eight bytes.
  const high = Math.floor(length / 0x20000000), low = (length % 0x20000000) * 8;
  const end = tail.byteLength;
  for (let index = 0; index < 4; index++) {
    tail[end - 8 + index] = (high >>> (24 - index * 8)) & 0xff;
    tail[end - 4 + index] = (low >>> (24 - index * 8)) & 0xff;
  }
  for (let offset = 0; offset < end; offset += 64) compress(state, words, tail, offset);
  let hex = "";
  for (let index = 0; index < 8; index++) hex += (state[index]! >>> 0).toString(16).padStart(8, "0");
  return hex;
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
export function decodeKnowledgeBase64(value: string): Uint8Array | null {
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

/** Exactly the stored bytes: canonical base64 (or the empty text) of `size` bytes with digest `sha256`. */
function contentMatches(dataBase64: string, attachment: ReadAttachment): boolean {
  if (attachment.size === 0 ? dataBase64 !== "" : knowledgeAttachmentDecodedBytes(dataBase64) !== attachment.size) return false;
  const bytes = decodeKnowledgeBase64(dataBase64);
  return bytes !== null && bytes.byteLength === attachment.size && knowledgeSha256Hex(bytes) === attachment.sha256;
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
  same(value.attachment.projectId === request.projectId && value.attachment.id === request.attachmentId);
  ensure(contentMatches(value.dataBase64, value.attachment));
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
