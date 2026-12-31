import { z } from "zod";
import { knowledgeSourceSchema } from "@/shared/contracts/knowledge-memory-schemas";
import { taskCurrentStateSchema } from "@/shared/contracts/knowledge-task-state";
import { KNOWLEDGE_AUTHENTICATION_METHODS, KNOWLEDGE_PROVENANCE_METHODS } from "@/shared/contracts/operator-provenance";
import { isKnowledgeProjectId } from "@/server/modules/identity";
import type { KnowledgeImportOrigin, KnowledgeProjectExportManifest, KnowledgeProjectSnapshot } from "./contracts";

const id = z.string().min(1).max(160);
const timestamp = z.string().datetime({ offset: true });
const revision = z.number().int().positive();
/** An unpaired surrogate. SQLite stores U+FFFD in its place, so the content would change and two IDs could become one. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
function wellFormed(value: unknown): boolean {
  if (typeof value === "string") return !ILL_FORMED.test(value);
  if (value === null || typeof value !== "object") return true;
  return Array.isArray(value) ? value.every(item => wellFormed(item)) : Object.entries(value).every(([key, item]) => wellFormed(key) && wellFormed(item));
}
/** Whether `text` is JSON of `schema`. An unpaired surrogate escaped in it is allowed: its text is ASCII, SQLite keeps it, and a Hub import can write one. */
function nested(schema: z.ZodType, text: string): boolean {
  try { return schema.safeParse(JSON.parse(text)).success; } catch { return false; }
}
const json = (schema: z.ZodType) => z.string().refine(value => nested(schema, value), "Invalid nested JSON.");
const nullableJson = (schema: z.ZodType) => z.string().nullable().refine(value => value === null || nested(schema, value), "Invalid nested JSON.");
const projectId = { project_id: id };
const authored = { created_by: id, created_at: timestamp };
const record = { id, ...projectId };
const recordKind = z.enum(["thread", "reply", "task", "memory"]);

const project = z.strictObject({ id, name: z.string().min(1).max(120), status: z.enum(["active", "archived"]), revision, created_at: timestamp, updated_at: timestamp });
const thread = z.strictObject({ ...record, title: z.string().min(1).max(200), body: z.string().min(1).max(65536), revision, ...authored, updated_at: timestamp });
const reply = z.strictObject({ ...record, thread_id: id, body: z.string().min(1).max(65536), revision, ...authored, updated_at: timestamp });
const task = z.strictObject({ ...record, title: z.string().min(1).max(200), description: z.string().min(1).max(65536), status: z.enum(["open", "in_progress", "blocked", "done", "archived"]), priority: z.enum(["now", "next", "later"]), revision, ...authored, updated_at: timestamp,
  current_state_json: nullableJson(taskCurrentStateSchema).optional() });
const memory = z.strictObject({ ...record, title: z.string().min(1).max(200), body: z.string().min(1).max(65536), category: z.enum(["decision", "question", "note"]),
  tags_json: json(z.array(z.string().max(100)).max(100)), legacy_id: z.string().max(160).nullable(), sources_json: json(z.array(knowledgeSourceSchema).max(100)),
  status: z.enum(["active", "archived", "superseded"]), superseded_by_json: nullableJson(z.strictObject({ id, revision })),
  approval_json: nullableJson(z.strictObject({ revision, principalId: id, approvedAt: timestamp })), revision, ...authored, updated_at: timestamp });
const relation = z.strictObject({ ...record, type: z.enum(["derived_from", "blocks", "relates_to", "supersedes"]), source_kind: recordKind, source_id: id, target_kind: recordKind, target_id: id, revision, ...authored });
/**
 * A history row of a project export. Version 1 records the closed
 * authentication methods only; version 2 adds the reserved operator author's
 * local methods (schema 56), whose pairing with the reserved ID the importer
 * checks in both directions (`project-transfer.ts`). A task state's method is
 * read by the state's own schema in both versions; the importer keeps local
 * methods out of version 1 there too.
 */
const historyOf = (methods: readonly [string, ...string[]]) => z.strictObject({ ordinal: z.number().int().positive(), ...projectId, record_kind: z.enum(["project", "thread", "reply", "task", "memory", "relation"]), record_id: id,
  operation: z.enum(["created", "updated", "archived", "linked", "unlinked", "approved", "superseded"]), previous_json: nullableJson(z.unknown()), principal_id: id,
  authentication_method: z.enum(methods), revision, created_at: timestamp });
const attachment = z.strictObject({ ...record, record_kind: recordKind, record_id: id, filename: z.string().min(1).max(255), media_type: z.string().min(1).max(255),
  size: z.number().int().positive(), sha256: z.string().regex(/^[a-f0-9]{64}$/), ...authored });
const importSource = z.strictObject({ ...record, source_id:id, source_repository:z.string().min(1).max(4096), source_commit:z.string().regex(/^[a-f0-9]{40}$/), source_path:z.string().min(1).max(4096), legacy_id:z.string().max(160).nullable(),
  source_sha256:z.string().regex(/^[a-f0-9]{64}$/), mapping_version:z.number().int().positive(), target_kind:z.string().max(100).nullable(), target_id:id.nullable(), target_revision:revision.nullable().optional().default(null), original_payload_json:nullableJson(z.unknown()), created_at:timestamp });

/**
 * Both historical IDs are exactly what a release stored: its transfer took any
 * 1 to 160 UTF-16 units, so white space at either end, white space alone,
 * U+FEFF and U+0000 are part of the ID. Neither is trimmed or refused for it.
 */
const importOrigin = z.strictObject({ ...projectId, source_id: id, derivation_project_id: id.refine(value => !isKnowledgeProjectId(value), "A project ID inside the grammar is never repaired.") });

const snapshotOf = (methods: readonly [string, ...string[]], extra: z.ZodRawShape = {}) => z.strictObject({ project, threads:z.array(thread), replies:z.array(reply), tasks:z.array(task), memories:z.array(memory), relations:z.array(relation), history:z.array(historyOf(methods)), attachments:z.array(attachment), importSources:z.array(importSource).default([]), requiredPrincipals:z.array(id), ...extra });
const snapshotSchemas = { 1: snapshotOf(KNOWLEDGE_AUTHENTICATION_METHODS), 2: snapshotOf(KNOWLEDGE_PROVENANCE_METHODS, { importOrigins: z.array(importOrigin).optional() }) } as const;
const count=z.number().int().nonnegative();
/**
 * The export formats this build reads. 1: every export before schema 56, and
 * any later export whose project names no reserved operator author and has no
 * import origin. 2: an export of a project that does (the reserved ID, or a
 * local method in history or a task state) or that has one (`importOrigins`).
 * Any other version is reported as unsupported, never read as version 1. A memory approval by the reserved author exists in format 2
 * only, and the importer admits it only with its matching history event.
 */
export const KNOWLEDGE_EXPORT_FORMAT_VERSIONS = Object.freeze([1, 2] as const);
export type KnowledgeExportFormatVersion = typeof KNOWLEDGE_EXPORT_FORMAT_VERSIONS[number];
export const isKnowledgeExportFormatVersion = (value: unknown): value is KnowledgeExportFormatVersion => (KNOWLEDGE_EXPORT_FORMAT_VERSIONS as readonly unknown[]).includes(value);
/**
 * The lowest source schema each format can come from. Format 2 records the
 * reserved operator author, which exists from schema step 56
 * (`OPERATOR_PRINCIPAL_VERSION`; a test compares the two), so a format 2
 * manifest naming an older source schema is refused. One with import origins
 * needs {@link KNOWLEDGE_IMPORT_ORIGINS_MINIMUM_SCHEMA}.
 */
export const KNOWLEDGE_EXPORT_FORMAT_MINIMUM_SCHEMA: Readonly<Record<KnowledgeExportFormatVersion, number>> = Object.freeze({ 1: 1, 2: 56 });
/** The schema step that creates `knowledge_import_origins`: no older source has an import origin to export. */
export const KNOWLEDGE_IMPORT_ORIGINS_MINIMUM_SCHEMA = 64;
/**
 * The source schemas no release ever had: the internal steps of the one
 * upgrade from 49 to 64. A store past them refuses a bundle that names one. A
 * store within them, which only a versioned fixture opens, reads them as
 * before. These are historical versions, not a range below the current schema:
 * a later schema step does not move them. A manifest is untrusted either way,
 * so a schema outside the range proves no release.
 */
export const KNOWLEDGE_EXPORT_UNRELEASED_SCHEMAS = Object.freeze({ first: 50, last: 63 });
/**
 * A manifest as read, before its format is checked: `formatVersion` is any
 * positive integer here, and the importer narrows it with
 * {@link isKnowledgeExportFormatVersion} instead of trusting a cast.
 */
export type ParsedKnowledgeProjectExportManifest = Omit<KnowledgeProjectExportManifest, "formatVersion"> & { formatVersion: number };
const manifestSchema=z.strictObject({formatVersion:z.number().int().positive(),applicationVersion:z.string().min(1).max(100),schemaVersion:z.number().int().positive(),createdAt:timestamp,projectId:id,
  data:z.strictObject({file:z.literal("project.json"),size:z.number().int().positive(),sha256:z.string().regex(/^[a-f0-9]{64}$/)}),
  attachments:z.array(z.strictObject({file:z.string().min(1),size:z.number().int().positive(),sha256:z.string().regex(/^[a-f0-9]{64}$/)})),
  counts:z.strictObject({threads:count,replies:count,tasks:count,memories:count,relations:count,history:count,attachments:count,importSources:count.optional().default(0),importOrigins:count.positive().optional()})});

/** Parses a snapshot of the given export format (version 1 unless stated). Provenance pairing and approvals are the importer's next check. */
export function parseKnowledgeProjectSnapshot(value: unknown, formatVersion: KnowledgeExportFormatVersion = 1): KnowledgeProjectSnapshot {
  if (!isKnowledgeExportFormatVersion(formatVersion)) throw new TypeError("Unsupported knowledge export version.");
  if (!wellFormed(value)) throw new TypeError("A knowledge export holds text that is not well-formed.");
  return snapshotSchemas[formatVersion].parse(value) as KnowledgeProjectSnapshot;
}
export function parseKnowledgeProjectExportManifest(value:unknown):ParsedKnowledgeProjectExportManifest{return manifestSchema.parse(value) as ParsedKnowledgeProjectExportManifest;}

/** Whether `value` is one import origin as format 2 carries it. */
export function isKnowledgeImportOrigin(value: unknown): value is KnowledgeImportOrigin { return wellFormed(value) && importOrigin.safeParse(value).success; }
