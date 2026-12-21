import { z } from "zod";
import { knowledgeEvidenceSchema, knowledgeSchemas } from "./knowledge";

/**
 * Input contract of the Knowledge attachment family on the operations surface
 * (D3-2c; dispositions section 3.8, rows 7.33 to 7.37 of section 5.7).
 * Unmounted and browser-safe: it imports no operation, controller or Node
 * code, and the legacy `knowledgeSchemas` entries stay unchanged.
 *
 * Each schema reuses the fields of the legacy entry of the same name and
 * differs from it in this way only:
 *
 * - No top-level `idempotencyKey` on `create_attachment`: the runner carries
 *   the key beside the input, and an unkeyed upload is permitted.
 * - `projectId` is exact and untrimmed, in the contract's project ID grammar.
 * - Record IDs (`recordId`, `attachmentId`, `evidence.taskId`) are exact and
 *   untrimmed in the grammar imports may store: 1 to 160 UTF-16 code units,
 *   not blank. Surrounding spaces are kept, never normalized.
 * - A manifest has 1 to 10000 entries with unique filenames. An entry's retry
 *   key is in the runner's key grammar (1 to 128 of `A-Za-z0-9._:-`), unique
 *   in the manifest, and needs `mediaType`. Declared evidence targets a task
 *   and its `taskId` equals `recordId` exactly. The whole parsed manifest is
 *   bounded by `KNOWLEDGE_ATTACHMENT_BATCH_BYTES` as JSON.
 * - `dataBase64` is canonical, padded RFC 4648 base64, not empty, at most
 *   `KNOWLEDGE_ATTACHMENT_BASE64_CHARS` characters, checked by one linear
 *   scan. The decoded size and the SHA-256 are not checked here: the domain
 *   refuses a payload over the file limit as `payload_too_large` and compares
 *   the hash before anything is published.
 *
 * `parseKnowledgeAttachment` copies the raw input once into plain JSON data
 * before any schema sees it, as `parseKnowledgeContent` does, with the node
 * and text budgets of the named operation: only plain objects and dense
 * arrays, own enumerable data properties, string keys other than
 * `__proto__`, well-formed strings, finite numbers, booleans and `null`. Each
 * property is read once. Every refusal is the same plain `Error`; the
 * operation layer owns the public error.
 */

/** The contract's project ID grammar (`operations.ts`), exact and untrimmed. */
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** The runner's idempotency key grammar (dispositions section 4.10). */
const RETRY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

/** Largest `create_attachment` request, UTF-8 bytes; also its raw text budget. */
export const KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES = 14_100_000;
/** Largest `check_attachment_batch` request and parsed manifest as JSON, UTF-8 bytes. */
export const KNOWLEDGE_ATTACHMENT_BATCH_BYTES = 4 * 1024 * 1024;
/** Largest request of the other attachment operations, UTF-8 bytes, as the legacy limit. */
export const KNOWLEDGE_ATTACHMENT_REQUEST_BYTES = 65_536;
/** Characters of `dataBase64`, as the legacy schema. */
export const KNOWLEDGE_ATTACHMENT_BASE64_CHARS = 14_000_000;
/** Entries of one manifest. */
export const KNOWLEDGE_ATTACHMENT_MANIFEST_FILES = 10_000;
/** Raw input bounds, applied while copying and before any schema runs. */
export const KNOWLEDGE_ATTACHMENT_MAX_DEPTH = 8;
/** Nodes of a manifest: each entry has at most six, plus room for the envelope and evidence. */
export const KNOWLEDGE_ATTACHMENT_BATCH_NODES = KNOWLEDGE_ATTACHMENT_MANIFEST_FILES * 6 + 32;
/** Nodes of any other attachment input. */
export const KNOWLEDGE_ATTACHMENT_MAX_NODES = 64;
/** The message of every refusal. */
export const KNOWLEDGE_ATTACHMENT_INVALID_INPUT = "invalid_knowledge_attachment";

/** UTF-8 bytes of a string; a lone surrogate counts as its replacement character. */
function utf8Bytes(value: string): number {
  let bytes = 0;
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit < 0x80) bytes += 1;
    else if (unit < 0x800) bytes += 2;
    else if (unit >= 0xd800 && unit <= 0xdbff && index + 1 < value.length) {
      const next = value.charCodeAt(index + 1);
      if (next >= 0xdc00 && next <= 0xdfff) { bytes += 4; index++; } else bytes += 3;
    } else bytes += 3;
  }
  return bytes;
}

/** No lone surrogate, by one linear scan: the upload can be 14 million characters. */
function wellFormed(value: string): boolean {
  for (let index = 0; index < value.length; index++) {
    const unit = value.charCodeAt(index);
    if (unit < 0xd800 || unit > 0xdfff) continue;
    if (unit > 0xdbff || index + 1 >= value.length) return false;
    const next = value.charCodeAt(index + 1);
    if (next < 0xdc00 || next > 0xdfff) return false;
    index++;
  }
  return true;
}

/** RFC 4648 alphabet value of each ASCII code, -1 outside it. */
const SEXTETS = (() => {
  const table = new Int8Array(128).fill(-1);
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";
  for (let index = 0; index < alphabet.length; index++) table[alphabet.charCodeAt(index)] = index;
  return table;
})();

/**
 * Canonical padded RFC 4648 base64 of at least one byte: whole quanta, at
 * most two `=` at the end only, and zero bits after the last encoded byte,
 * so the text is exactly what encoding its bytes gives back. No regular
 * expression runs over the payload.
 */
export function isCanonicalKnowledgeBase64(value: string): boolean {
  const length = value.length;
  if (length === 0 || length > KNOWLEDGE_ATTACHMENT_BASE64_CHARS || length % 4 !== 0) return false;
  const padding = value.charCodeAt(length - 1) !== 0x3d ? 0 : value.charCodeAt(length - 2) === 0x3d ? 2 : 1;
  const end = length - padding;
  let last = 0;
  for (let index = 0; index < end; index++) {
    const unit = value.charCodeAt(index);
    const sextet = unit < 128 ? SEXTETS[unit] : -1;
    if (sextet < 0) return false;
    last = sextet;
  }
  return padding === 0 || (last & (padding === 1 ? 0x03 : 0x0f)) === 0;
}

/** Decoded bytes of base64 that `isCanonicalKnowledgeBase64` accepted, without decoding it. */
export function knowledgeAttachmentDecodedBytes(dataBase64: string): number {
  const length = dataBase64.length;
  const padding = length === 0 || dataBase64.charCodeAt(length - 1) !== 0x3d ? 0 : dataBase64.charCodeAt(length - 2) === 0x3d ? 2 : 1;
  return (length / 4) * 3 - padding;
}

const jsonBytes = (value: unknown): number => utf8Bytes(JSON.stringify(value));

const legacyBatch = knowledgeSchemas.check_attachment_batch.shape;
const legacyEntry = legacyBatch.files.element.shape;
const legacyUpload = knowledgeSchemas.create_attachment.shape;

const projectId = z.string().regex(PROJECT_ID);
const recordId = z.string().min(1).max(160).regex(/\S/);
const project = { projectId };
const target = { ...project, recordId };

const manifestEntry = z.strictObject({
  filename: legacyEntry.filename,
  size: legacyEntry.size,
  sha256: legacyEntry.sha256,
  mediaType: legacyUpload.mediaType.optional(),
  idempotencyKey: z.string().regex(RETRY_KEY).optional(),
}).refine(file => file.idempotencyKey === undefined || file.mediaType !== undefined);

/** Unique filenames and unique retry keys, exact as given. */
const manifest = z.array(manifestEntry).min(1).max(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES).refine(files => {
  const filenames = new Set<string>(), keys = new Set<string>();
  for (const file of files) {
    if (filenames.has(file.filename)) return false;
    filenames.add(file.filename);
    if (file.idempotencyKey === undefined) continue;
    if (keys.has(file.idempotencyKey)) return false;
    keys.add(file.idempotencyKey);
  }
  return true;
});

const evidence = knowledgeEvidenceSchema.extend({ taskId: recordId });
const dataBase64 = z.string().max(KNOWLEDGE_ATTACHMENT_BASE64_CHARS).refine(isCanonicalKnowledgeBase64);

/** Suffix-keyed strict schemas, in the matrix's row order. */
export const knowledgeAttachmentSchemas = Object.freeze({
  attachments: knowledgeSchemas.attachments.extend(target),
  attachment_policy: knowledgeSchemas.attachment_policy.extend(project),
  check_attachment_batch: knowledgeSchemas.check_attachment_batch.extend({ ...target, files: manifest, evidence: evidence.optional() })
    .refine(input => input.evidence === undefined || (input.recordKind === "task" && input.evidence.taskId === input.recordId)),
  attachment: knowledgeSchemas.attachment.extend({ ...project, attachmentId: recordId }),
  create_attachment: knowledgeSchemas.create_attachment.omit({ idempotencyKey: true }).extend({ ...target, dataBase64 }),
});

export type KnowledgeAttachmentName = keyof typeof knowledgeAttachmentSchemas;
export type KnowledgeAttachmentInput<N extends KnowledgeAttachmentName> = z.output<(typeof knowledgeAttachmentSchemas)[N]>;
export type KnowledgeAttachmentRequest = {
  [K in KnowledgeAttachmentName]: { operation: K; input: KnowledgeAttachmentInput<K> }
}[KnowledgeAttachmentName];

/** The exact allowlist, in the matrix's row order. */
export const knowledgeAttachmentNames: readonly KnowledgeAttachmentName[] = Object.freeze([
  "attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment",
] as const);

/** Own keys only: an inherited name such as `constructor` or `__proto__` is not an operation. */
export function isKnowledgeAttachmentName(name: unknown): name is KnowledgeAttachmentName {
  return typeof name === "string" && Object.prototype.hasOwnProperty.call(knowledgeAttachmentSchemas, name);
}

function checked(name: KnowledgeAttachmentName): KnowledgeAttachmentName {
  if (!isKnowledgeAttachmentName(name)) throw new TypeError("Unknown Knowledge attachment operation.");
  return name;
}

/** Whether the operation is a retained mutation: only `create_attachment`. Throws for a name outside the allowlist. */
export function isKnowledgeAttachmentWrite(name: KnowledgeAttachmentName): boolean {
  return checked(name) === "create_attachment";
}

/** Largest request of the operation in UTF-8 bytes. Throws for a name outside the allowlist. */
export function knowledgeAttachmentRequestBytes(name: KnowledgeAttachmentName): number {
  switch (checked(name)) {
    case "create_attachment": return KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES;
    case "check_attachment_batch": return KNOWLEDGE_ATTACHMENT_BATCH_BYTES;
    default: return KNOWLEDGE_ATTACHMENT_REQUEST_BYTES;
  }
}

/**
 * Largest released result of the operation in UTF-8 bytes, kept local to the
 * operation. A download carries base64 of up to 10 MiB (13,981,016
 * characters) inside this bound. Throws for a name outside the allowlist.
 */
export function knowledgeAttachmentResponseBytes(name: KnowledgeAttachmentName): number {
  switch (checked(name)) {
    case "attachment": return KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES;
    case "check_attachment_batch": return 8 * 1024 * 1024;
    case "attachments": return 2 * 1024 * 1024;
    default: return 256 * 1024;
  }
}

const refusal = () => new Error(KNOWLEDGE_ATTACHMENT_INVALID_INPUT);

interface Budget { nodes: number; units: number; maxNodes: number; maxUnits: number }

function text(value: string, budget: Budget): string {
  budget.units += value.length;
  if (budget.units > budget.maxUnits || !wellFormed(value)) throw refusal();
  return value;
}

/** A fresh plain-data copy; objects get a null prototype so no inherited field reaches a schema. */
function copy(value: unknown, depth: number, budget: Budget): unknown {
  if (++budget.nodes > budget.maxNodes) throw refusal();
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return text(value, budget);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw refusal();
    return value === 0 ? 0 : value;
  }
  if (typeof value !== "object" || depth >= KNOWLEDGE_ATTACHMENT_MAX_DEPTH) throw refusal();
  const remaining = budget.maxNodes - budget.nodes;
  if (Array.isArray(value)) {
    if (Object.getPrototypeOf(value) !== Array.prototype) throw refusal();
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, "length");
    const length: unknown = lengthDescriptor && "value" in lengthDescriptor ? lengthDescriptor.value : undefined;
    if (typeof length !== "number" || length > remaining) throw refusal();
    // Every index below is present, so an equal count leaves no room for another key.
    if (Reflect.ownKeys(value).length !== length + 1) throw refusal();
    const result: unknown[] = [];
    for (let index = 0; index < length; index++) {
      const descriptor = Object.getOwnPropertyDescriptor(value, String(index));
      if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw refusal();
      result.push(copy(descriptor.value, depth + 1, budget));
    }
    return result;
  }
  const prototype: unknown = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) throw refusal();
  const keys = Reflect.ownKeys(value);
  if (keys.length > remaining) throw refusal();
  const result: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  for (const key of keys) {
    if (typeof key !== "string" || key === "__proto__") throw refusal();
    text(key, budget);
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !("value" in descriptor) || !descriptor.enumerable) throw refusal();
    result[key] = copy(descriptor.value, depth + 1, budget);
  }
  return result;
}

/**
 * Validates one input of an allowlisted operation. `raw` must be JSON-domain
 * data (an absent field is absent, never `undefined`). Its strings and keys
 * may use at most `knowledgeAttachmentRequestBytes(name)` UTF-16 code units,
 * which every request within that byte bound satisfies. Throws a plain
 * `Error` with `KNOWLEDGE_ATTACHMENT_INVALID_INPUT` for any refusal, unknown
 * names included; nothing about the input reaches the message.
 */
export function parseKnowledgeAttachment(name: KnowledgeAttachmentName, raw: unknown): KnowledgeAttachmentRequest {
  if (!isKnowledgeAttachmentName(name)) throw refusal();
  let data: unknown;
  try {
    const batch = name === "check_attachment_batch";
    const budget: Budget = {
      nodes: 0, units: 0,
      maxNodes: batch ? KNOWLEDGE_ATTACHMENT_BATCH_NODES : KNOWLEDGE_ATTACHMENT_MAX_NODES,
      maxUnits: knowledgeAttachmentRequestBytes(name),
    };
    const plain = copy(raw, 0, budget);
    if (typeof plain !== "object" || plain === null || Array.isArray(plain)) throw refusal();
    const schema: z.ZodType = knowledgeAttachmentSchemas[name];
    const parsed = schema.safeParse(plain);
    if (!parsed.success) throw refusal();
    data = parsed.data;
    // Escaped text can outgrow its code units. A manifest is bounded as JSON; an upload stays far below
    // its bound without that check, since base64 needs no escape and its other fields are short.
    if (batch && jsonBytes(data) > KNOWLEDGE_ATTACHMENT_BATCH_BYTES) throw refusal();
  } catch {
    throw refusal();
  }
  return { operation: name, input: data } as KnowledgeAttachmentRequest;
}
