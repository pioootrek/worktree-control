import { createHash } from "node:crypto";
import { types } from "node:util";
import { z } from "zod";
import {
  isCanonicalKnowledgeBase64, KNOWLEDGE_ATTACHMENT_MANIFEST_FILES, knowledgeAttachmentDecodedBytes, knowledgeAttachmentResponseBytes,
  type KnowledgeAttachmentName,
} from "@/shared/contracts/knowledge-attachment-operations";
import { projectId as contractProjectId } from "@/shared/contracts/operations";
import { OperationError } from "./errors";
import { knowledgeRecordAddress, type KnowledgeRecordAddress, type KnowledgeRecordRefKind } from "./knowledge-record";
import { canonicalJson, MAX_PAGE_SIZE, serializeRelease } from "./release";
import type { ResolvedResources } from "./requirements";

/**
 * Release projection of the five Knowledge attachment operations (D3-2c;
 * dispositions section 3.8, rows 7.33 to 7.37 of section 5.7). The results
 * are the shared contracts of `@/shared/contracts/knowledge-attachments`:
 *
 * - `attachments`: a page `{ items, nextOffset }` of one record's attachments;
 * - `attachment_policy`: the project's `KnowledgeAttachmentPolicy`;
 * - `check_attachment_batch`: the `KnowledgeAttachmentPreflight` of a manifest;
 * - `attachment`: `{ attachment, dataBase64, disposition: "attachment" }`;
 * - `create_attachment`: `{ value }` with the stored attachment, never `replayed`.
 *
 * The runner calls {@link projectAttachmentResult} on a write's candidate
 * before the commit point, on release and on replay; it is pure and
 * deterministic. The value is first copied by the strict release serializer
 * (no accessor, proxy, `toJSON`, class instance, cycle or non-JSON value, at
 * most `MAX_RELEASE_NODES` values), then checked against exact allowlists at
 * every level and returned unchanged: nothing is added, renamed, trimmed or
 * reordered.
 *
 * Beyond the field grammars the projection checks what the result claims:
 *
 * - every attachment and policy belongs to the resolved project; a page's
 *   attachments all belong to one record, as the store selects them; the
 *   downloaded attachment is the resolved `attachment` record; a created
 *   attachment is attached to the resolved record, of its kind;
 * - a download's `dataBase64` is canonical padded RFC 4648 base64 (exactly
 *   what `Buffer#toString("base64")` produces), and its decoded bytes have
 *   the attachment's `size` and `sha256`;
 * - a policy's `remaining` and `exceeded` are exactly those its `limits`,
 *   `used` and `largestFileBytes` give (`KnowledgeAttachmentService.policy`);
 * - a preflight's project violations are exactly those of its policy and
 *   `incoming`, its file violations are consistent with them, `accepted`
 *   holds exactly when there is no violation, and evidence names the
 *   resolved task.
 *
 * `relativePath` is the only path a result can carry. It appears only on an
 * imported memory attachment that is read (never on a written one) and has
 * exactly the grammar the store derives it with (`withAttachmentPaths` in
 * `knowledge-queries.ts`): `/`-separated non-empty segments, none `.` or
 * `..`, no backslash or C0 control character, the last one the filename.
 *
 * Stored metadata keeps the widest legitimate bounds: a logical transfer may
 * import any 1–255 unit filename, and a Hub import an empty file. Values the
 * running controller writes now (a new upload, a manifest name) have the
 * upload grammar.
 *
 * A result above the operation's response bound
 * (`knowledgeAttachmentResponseBytes`) is `payload_too_large`/`result_too_large`;
 * any other fault, whatever throws it, is `internal`/`invalid_projection`.
 */

/** The operations this module projects, in the matrix's row order. */
export const KNOWLEDGE_ATTACHMENT_PROJECTION_NAMES = Object.freeze([
  "attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment",
] as const satisfies readonly KnowledgeAttachmentName[]);
type ProjectedName = typeof KNOWLEDGE_ATTACHMENT_PROJECTION_NAMES[number];

/** The longest stored relative path: the transfer bound of an import source path, of which it is a suffix. */
export const KNOWLEDGE_ATTACHMENT_RELATIVE_PATH_LENGTH = 4096;
/** Supported policy ceilings (`attachmentLimits` in `modules/knowledge/attachment-policy.ts`). */
const MAX_FILE_BYTES = 10 * 1024 * 1024;
const MAX_PROJECT_BYTES = 1024 * 1024 * 1024;
const MAX_PROJECT_FILES = 10_000;

const fault = () => new OperationError("internal", "invalid_projection");
const tooLarge = () => new OperationError("payload_too_large", "result_too_large");
const ensure = (condition: boolean): void => { if (!condition) throw fault(); };

// A lone surrogate: SQLite stores it as U+FFFD, so a stored value never has one.
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const wellFormed = (value: string) => !ILL_FORMED.test(value);

// Field grammars -------------------------------------------------------------

/** A stored record or principal ID: the reference grammar of `knowledge-record.ts`. */
const recordId = z.string().min(1).max(160).refine(wellFormed);
/** Checked by equality with the resolved project, which already has the contract grammar. */
const projectField = z.string();
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Stored timestamps are released verbatim: imported rows keep their own spelling. */
const time = z.string().min(1).max(64).refine(wellFormed);
const sha256 = z.string().regex(/^[a-f0-9]{64}$/);
const recordKind = z.enum(["thread", "reply", "task", "memory"]);
const mediaType = z.string().min(1).max(255).refine(wellFormed);
/** A stored filename: a logical transfer imports any 1–255 unit name. */
const storedFilename = z.string().min(1).max(255).refine(wellFormed);
/** A filename the controller accepts now (upload and manifest grammar, `validateAttachmentFilename`). */
const uploadFilename = storedFilename.refine(value => value !== "." && value !== ".." && !/[/\\\u0000-\u001f\u007f]/.test(value));
/** A trimmed, bounded evidence text: the input schema trims it, so the released value has no outer whitespace. */
const trimmed = (max: number) => z.string().min(1).max(max).refine(value => value === value.trim() && wellFormed(value));
/** An exact, untrimmed record ID of the input contract: not blank, surrounding spaces kept. */
const exactRecordId = recordId.refine(value => /\S/.test(value));

/** Exactly the relative paths `withAttachmentPaths` derives; the filename match is checked with the row. */
const relativePath = z.string().min(1).max(KNOWLEDGE_ATTACHMENT_RELATIVE_PATH_LENGTH).refine(value => wellFormed(value)
  && value.split("/").every(part => part !== "" && part !== "." && part !== ".." && !/[\\\u0000-\u001f]/.test(part)));

// Rows -----------------------------------------------------------------------

const attachmentCore = {
  id: recordId, projectId: projectField, recordKind, recordId, filename: storedFilename, mediaType,
  // A Hub import may store an empty file (`size >= 0` in the schema).
  size: count, sha256, createdBy: recordId, createdAt: time,
};
/** A read attachment: an imported memory attachment may carry its proven relative path. */
const readAttachment = z.strictObject({ ...attachmentCore, relativePath: relativePath.optional() }).refine(value => value.relativePath === undefined
  || (value.recordKind === "memory" && value.relativePath.split("/").at(-1) === value.filename));
/** A new upload: the upload grammar, a non-empty payload, never a relative path. */
const writtenAttachment = z.strictObject({ ...attachmentCore, filename: uploadFilename, size: count.min(1) });
type Attachment = z.output<typeof readAttachment>;

const usage = z.strictObject({ bytes: count, files: count });
const limits = z.strictObject({
  fileBytes: z.number().int().min(1).max(MAX_FILE_BYTES),
  projectBytes: z.number().int().min(1).max(MAX_PROJECT_BYTES),
  projectFiles: z.number().int().min(1).max(MAX_PROJECT_FILES),
}).refine(value => value.fileBytes <= value.projectBytes);
type Limits = z.output<typeof limits>;
type Usage = z.output<typeof usage>;
const violation = z.strictObject({
  constraint: z.enum(["fileBytes", "projectBytes", "projectFiles"]),
  unit: z.enum(["bytes", "records"]),
  used: count, limit: count, incoming: count, remaining: count,
  filename: uploadFilename.optional(),
});
type Violation = z.output<typeof violation>;
const policy = z.strictObject({
  projectId: projectField,
  limits, used: usage, largestFileBytes: count, remaining: usage,
  // At most the two project constraints and the largest file.
  exceeded: z.array(violation).max(3),
  accounting: z.literal("logical_attachment_records"),
  physicalDiskUsage: z.null(),
});
type Policy = z.output<typeof policy>;
const evidence = z.strictObject({
  setId: trimmed(160), taskId: exactRecordId, commit: z.string().regex(/^[a-f0-9]{40}([a-f0-9]{24})?$/),
  command: trimmed(4096), result: z.enum(["passed", "failed", "interrupted", "inconclusive"]),
  executedAt: z.string().datetime({ offset: true }), scope: trimmed(4096),
});
const preflight = z.strictObject({
  policy,
  accepted: z.boolean(),
  incoming: usage,
  // One file violation per manifest entry at most, then the two project constraints.
  violations: z.array(violation).max(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES + 2),
  replayedFiles: z.array(uploadFilename).max(KNOWLEDGE_ATTACHMENT_MANIFEST_FILES),
  reservesCapacity: z.literal(false),
  atomicUpload: z.literal(false),
  evidence: evidence.optional(),
});
type Preflight = z.output<typeof preflight>;

// Derived facts ----------------------------------------------------------------

const sameValues = (actual: readonly unknown[], expected: readonly unknown[]) =>
  actual.length === expected.length && actual.every((item, index) => canonicalJson(item) === canonicalJson(expected[index]));

/** The project violations `attachmentViolations` gives for `used` plus `incoming`, in its order. */
function projectViolations(bounds: Limits, used: Usage, incoming: Usage): Violation[] {
  const result: Violation[] = [];
  for (const [constraint, key, unit] of [["projectBytes", "bytes", "bytes"], ["projectFiles", "files", "records"]] as const) {
    const limit = bounds[constraint];
    if (used[key] + incoming[key] > limit) result.push({ constraint, unit, used: used[key], limit, incoming: incoming[key], remaining: Math.max(0, limit - used[key]) });
  }
  return result;
}

function checkPolicy(value: Policy, project: string): void {
  const { limits: bounds, used, largestFileBytes } = value;
  ensure(value.projectId === project);
  // Sizes are non-negative: no bytes without a file, and the largest file is part of the total.
  ensure(largestFileBytes <= used.bytes && (used.files > 0 || used.bytes === 0));
  ensure(value.remaining.bytes === Math.max(0, bounds.projectBytes - used.bytes) && value.remaining.files === Math.max(0, bounds.projectFiles - used.files));
  const expected = projectViolations(bounds, used, { bytes: 0, files: 0 });
  if (largestFileBytes > bounds.fileBytes) expected.push({ constraint: "fileBytes", unit: "bytes", used: largestFileBytes, limit: bounds.fileBytes, incoming: 0, remaining: 0 });
  ensure(sameValues(value.exceeded, expected));
}

function checkPreflight(value: Preflight, scope: Scope): void {
  checkPolicy(value.policy, scope.project);
  const { limits: bounds, used } = value.policy;
  const { incoming, violations, replayedFiles } = value;
  // Every incoming entry declares at least one byte, and the manifest has 1 to 10000 entries.
  ensure(incoming.bytes >= incoming.files && (incoming.files > 0 || incoming.bytes === 0));
  const entries = incoming.files + replayedFiles.length;
  ensure(entries >= 1 && entries <= KNOWLEDGE_ATTACHMENT_MANIFEST_FILES);
  ensure(value.accepted === (violations.length === 0));
  // Manifest filenames are unique: no name is replayed twice or both replayed and new.
  const names = new Set(replayedFiles);
  ensure(names.size === replayedFiles.length);
  // Fully replayed sets admit nothing new and are accepted above the policy.
  if (incoming.files === 0) ensure(violations.length === 0);
  else {
    // File violations come first, one per oversized new entry, then exactly the project violations.
    const files = violations.filter(item => item.constraint === "fileBytes");
    ensure(sameValues(violations.slice(files.length), projectViolations(bounds, used, incoming)));
    ensure(files.length <= incoming.files);
    let declared = 0;
    for (const item of files) {
      ensure(item.filename !== undefined && !names.has(item.filename));
      names.add(item.filename!);
      ensure(item.unit === "bytes" && item.used === 0 && item.limit === bounds.fileBytes && item.remaining === bounds.fileBytes && item.incoming > bounds.fileBytes);
      declared += item.incoming;
    }
    ensure(declared <= incoming.bytes);
  }
  if (value.evidence !== undefined) {
    const record = resolved(scope);
    ensure(record.kind === "task" && value.evidence.taskId === record.id);
  }
}

/**
 * Whether `encoded` is exactly the canonical base64 of bytes of `size` and
 * `sha256`. An empty stored file (a Hub import) is the empty text. Otherwise
 * the text is checked by the contract's linear scan, never a regular
 * expression, and its decoded length before anything is decoded.
 */
function contentMatches(encoded: string, attachment: Attachment): boolean {
  if (attachment.size === 0 ? encoded !== "" : !isCanonicalKnowledgeBase64(encoded) || knowledgeAttachmentDecodedBytes(encoded) !== attachment.size) return false;
  const bytes = Buffer.from(encoded, "base64");
  return bytes.byteLength === attachment.size && createHash("sha256").update(bytes).digest("hex") === attachment.sha256;
}

// Resources ------------------------------------------------------------------

type Scope = { readonly project: string; readonly record: KnowledgeRecordAddress | null };
type Projection = {
  readonly record: readonly KnowledgeRecordRefKind[] | null;
  readonly schema: z.ZodType;
  readonly keys: readonly string[];
  check(value: never, scope: Scope): void;
  /** Checks after the size bound: decoding and hashing content. */
  readonly content?: (value: never) => void;
};

/** The resolved record of a record operation; its kind was checked against the operation when the scope was built. */
const resolved = (scope: Scope): KnowledgeRecordAddress => { if (!scope.record) throw fault(); return scope.record; };

function define<S extends z.ZodType>(record: readonly KnowledgeRecordRefKind[] | null, schema: S, keys: readonly string[],
  check: (value: z.output<S>, scope: Scope) => void, content?: (value: z.output<S>) => void): Projection {
  return Object.freeze({
    record: record === null ? null : Object.freeze([...record]), schema, keys: Object.freeze([...keys]),
    check: check as Projection["check"], ...(content ? { content: content as Projection["content"] } : {}),
  });
}

const TARGETS = ["thread", "reply", "task", "memory"] as const;
const page = z.strictObject({ items: z.array(readAttachment).max(MAX_PAGE_SIZE), nextOffset: count.nullable() });
const download = z.strictObject({ attachment: readAttachment, dataBase64: z.string(), disposition: z.literal("attachment") });

const PROJECTIONS: ReadonlyMap<string, Projection> = new Map<ProjectedName, Projection>([
  ["attachments", define(null, page, ["items", "nextOffset"], (value, scope) => {
    const ids = new Set<string>();
    const first = value.items[0];
    for (const item of value.items) {
      ensure(item.projectId === scope.project && !ids.has(item.id));
      ids.add(item.id);
      // The store selects one record's attachments.
      ensure(item.recordKind === first!.recordKind && item.recordId === first!.recordId);
    }
    // A further page follows a full, non-empty one.
    ensure(value.nextOffset === null || (value.items.length > 0 && value.nextOffset >= value.items.length));
  })],
  ["attachment_policy", define(null, policy, Object.keys(policy.shape), (value, scope) => checkPolicy(value, scope.project))],
  ["check_attachment_batch", define(TARGETS, preflight, Object.keys(preflight.shape), checkPreflight)],
  ["attachment", define(["attachment"], download, Object.keys(download.shape), ({ attachment }, scope) => {
    ensure(attachment.projectId === scope.project && attachment.id === resolved(scope).id);
  }, ({ attachment, dataBase64 }) => ensure(contentMatches(dataBase64, attachment)))],
  ["create_attachment", define(TARGETS, z.strictObject({ value: writtenAttachment }), ["value"], ({ value }, scope) => {
    const record = resolved(scope);
    ensure(value.projectId === scope.project && value.recordKind === record.kind && value.recordId === record.id);
  })],
]);

function projection(name: unknown): Projection {
  const found = typeof name === "string" ? PROJECTIONS.get(name) : undefined;
  if (!found) throw fault();
  return found;
}

const own = (source: unknown, key: string): unknown => {
  if (typeof source !== "object" || source === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
};

/** A plain copy of one resolved slot, or `undefined` when the slot is absent. */
function slot(resources: object, name: string): Record<string, unknown> | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(resources, name);
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor)) throw fault();
  const value = serializeRelease(descriptor.value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw fault();
  return value as Record<string, unknown>;
}

/**
 * The authorized project and, for a record operation, the resolved record:
 * slot `project` (a `project` reference to itself) and slot `record` (a
 * `knowledge_record` reference in that project: an `attachment` for a
 * download, an attachment target for a preflight and an upload). The list
 * and the policy have no `record` slot, and no other slot (symbol keys
 * included) is accepted; the resources object is never a proxy.
 */
function scopeOf(entry: Projection, resources: ResolvedResources): Scope {
  if (typeof resources !== "object" || resources === null || types.isProxy(resources)) throw fault();
  for (const key of Reflect.ownKeys(resources)) ensure(key === "project" || key === "record");
  const projectSlot = slot(resources, "project");
  const projectRef = own(projectSlot, "ref");
  const project = own(projectSlot, "projectId");
  contractProjectId(project);
  ensure(own(projectRef, "kind") === "project" && own(projectRef, "id") === project);
  const recordSlot = slot(resources, "record");
  if (entry.record === null) {
    ensure(recordSlot === undefined);
    return Object.freeze({ project: project as string, record: null });
  }
  const recordRef = own(recordSlot, "ref");
  ensure(own(recordRef, "kind") === "knowledge_record" && own(recordSlot, "projectId") === project);
  const record = knowledgeRecordAddress(own(recordRef, "id"));
  if (record === null) throw fault();
  ensure(record.projectId === project && entry.record.includes(record.kind));
  return Object.freeze({ project: project as string, record });
}

/**
 * The top-level keys a result of the operation may carry, for the runner's
 * release allowlist. Throws `internal`/`invalid_projection` for a name this
 * module does not project.
 */
export function attachmentPublicKeys(name: KnowledgeAttachmentName): readonly string[] {
  return projection(name).keys;
}

/**
 * The released result of one operation: a fresh plain copy of `value`,
 * checked field by field, against the resolved resources and, for a
 * download, against its content; otherwise unchanged. Throws
 * `payload_too_large`/`result_too_large` above the operation's response
 * bound and `internal`/`invalid_projection` for any other fault.
 */
export function projectAttachmentResult(name: KnowledgeAttachmentName, value: unknown, resources: ResolvedResources): object {
  let oversized = false;
  try {
    const entry = projection(name);
    const scope = scopeOf(entry, resources);
    const copy = serializeRelease(value);
    if (copy === null || typeof copy !== "object" || Array.isArray(copy)) throw fault();
    // Only checked: a schema's output is never released.
    if (!entry.schema.safeParse(copy).success) throw fault();
    entry.check(copy as never, scope);
    const bound = knowledgeAttachmentResponseBytes(name);
    if (!Number.isSafeInteger(bound) || bound < 1) throw fault();
    if (Buffer.byteLength(JSON.stringify(copy), "utf8") > bound) { oversized = true; throw tooLarge(); }
    entry.content?.(copy as never);
    return copy;
  } catch {
    throw oversized ? tooLarge() : fault();
  }
}
