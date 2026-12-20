import { projectId as contractProjectId, type ProjectId } from "@/shared/contracts/operations";
import type { ResourceRef } from "./requirements";

/**
 * The record kinds a `knowledge_record` reference can name. Each is looked up
 * only in its own table: `thread`, `reply`, `task`, `memory`, `relation` and
 * `attachment` in their Knowledge content tables, and `project` (the subject
 * of a project's own history) in the Knowledge project table, where the
 * record ID must equal the project ID.
 */
export const KNOWLEDGE_RECORD_KINDS = Object.freeze(["thread", "reply", "task", "memory", "relation", "project", "attachment"] as const);
export type KnowledgeRecordRefKind = typeof KNOWLEDGE_RECORD_KINDS[number];

/** The longest record ID a reference carries, in UTF-16 code units: the Knowledge ID bound (transfer and Hub import). */
export const KNOWLEDGE_RECORD_ID_LENGTH = 160;

/**
 * The longest encoded reference: `["` + project (160) + `","` + the longest
 * kind (10) + `","` + a record ID whose every code unit JSON escapes as six
 * characters (`\u0001`) + `"]`. Anything longer is refused before it is parsed.
 */
export const KNOWLEDGE_RECORD_REF_LENGTH = 2 + 160 + 3 + 10 + 3 + KNOWLEDGE_RECORD_ID_LENGTH * 6 + 2;

/** A decoded reference: the project, the kind and the record ID, all three validated. */
export interface KnowledgeRecordAddress {
  readonly projectId: ProjectId;
  readonly kind: KnowledgeRecordRefKind;
  readonly id: string;
}

// A lone surrogate: SQLite would bind it as U+FFFD and could then match another record's ID.
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

const isKind = (value: unknown): value is KnowledgeRecordRefKind => (KNOWLEDGE_RECORD_KINDS as readonly unknown[]).includes(value);
const isRecordId = (value: unknown): value is string =>
  typeof value === "string" && value.length > 0 && value.length <= KNOWLEDGE_RECORD_ID_LENGTH && !ILL_FORMED.test(value);

function contractProject(value: unknown): ProjectId | null {
  try { return contractProjectId(value); } catch { return null; }
}

/**
 * The typed reference of one Knowledge record in one project. The ID is the
 * canonical JSON array `[projectId, kind, recordId]`: every field is in it, a
 * string's quotes and backslashes are escaped, so two different triples never
 * give the same ID and no field can spill into another.
 *
 * The project must satisfy the contract's project ID grammar, the kind must be
 * one of {@link KNOWLEDGE_RECORD_KINDS}, and the record ID must be a
 * well-formed string of 1 to {@link KNOWLEDGE_RECORD_ID_LENGTH} code units.
 * Anything else is a programming error (`TypeError`): an operation validates
 * its input before it names resources. A `project` reference whose record ID
 * differs from its project is well-formed and resolves to not-found.
 *
 * Only the operations module builds these references; the resolver decodes
 * them with {@link knowledgeRecordAddress}.
 */
export function knowledgeRecordRef(projectId: string, kind: KnowledgeRecordRefKind, id: string): ResourceRef {
  const project = contractProject(projectId);
  if (project === null || !isKind(kind) || !isRecordId(id)) throw new TypeError("Invalid Knowledge record reference.");
  return Object.freeze({ kind: "knowledge_record" as const, id: JSON.stringify([project, kind, id]) });
}

/**
 * The address a `knowledge_record` reference ID encodes, or `null` when it is
 * not exactly what {@link knowledgeRecordRef} produces: too long, not JSON,
 * not an array of three strings, any field invalid, or any other spelling of
 * the same triple (whitespace, escapes, key order). Never throws.
 */
export function knowledgeRecordAddress(encoded: unknown): KnowledgeRecordAddress | null {
  if (typeof encoded !== "string" || encoded.length === 0 || encoded.length > KNOWLEDGE_RECORD_REF_LENGTH) return null;
  let parsed: unknown;
  try { parsed = JSON.parse(encoded); } catch { return null; }
  if (!Array.isArray(parsed) || parsed.length !== 3) return null;
  const [project, kind, id] = parsed as unknown[];
  const projectId = contractProject(project);
  if (projectId === null || !isKind(kind) || !isRecordId(id)) return null;
  if (JSON.stringify([projectId, kind, id]) !== encoded) return null;
  return Object.freeze({ projectId, kind, id });
}
