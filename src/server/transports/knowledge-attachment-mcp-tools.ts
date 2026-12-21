import { z } from "zod";
import {
  isKnowledgeAttachmentWrite, KNOWLEDGE_ATTACHMENT_BASE64_CHARS, KNOWLEDGE_ATTACHMENT_BATCH_BYTES, KNOWLEDGE_ATTACHMENT_MANIFEST_FILES,
  KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES, knowledgeAttachmentNames, knowledgeAttachmentResponseBytes, knowledgeAttachmentSchemas,
  type KnowledgeAttachmentName,
} from "@/shared/contracts/knowledge-attachment-operations";

/**
 * MCP descriptors of the Knowledge attachment family on `/mcp/operations`
 * (D3-2c; dispositions section 3.8, rows 7.33 to 7.37 of section 5.7): one
 * tool per name of `knowledgeAttachmentNames`. The descriptors have the shape
 * of `OPERATIONS_MCP_TOOLS` entries, which include them; this module imports
 * nothing from `operations-mcp.ts`, so that inclusion cannot form a cycle.
 *
 * None is `fullAuthorityOnly`: an agent account can hold the attachment
 * permissions, so every caller sees all five, and the runner decides each
 * call's authority as on every other transport.
 *
 * Each input schema is generated from the attachment contract's strict
 * schema exactly as `knowledge-content-mcp-tools.ts` generates the content
 * schemas (zod's generator, input side, draft 2020-12, everything inline,
 * dialect URI dropped). Only `create_attachment` is a write: it adds the
 * transport's optional top-level `idempotencyKey`, advertised exactly as on
 * `knowledge_create_thread`, which the adapter removes before the parse. The
 * `idempotencyKey` of a manifest entry is part of the batch check's input and
 * stays in it.
 *
 * The schema only advertises the input: `parseKnowledgeAttachment` stays the
 * one validation on every transport. Bounds JSON Schema cannot state are the
 * parse's alone and are named in the descriptions where callers need them:
 * canonical base64, unique filenames and keys, a retry key's media type, the
 * evidence's task, the manifest's size as JSON and the raw request ceilings.
 */

/** The reserved top-level argument of a mutation tool, as `MCP_IDEMPOTENCY_ARGUMENT`. */
const IDEMPOTENCY_ARGUMENT = "idempotencyKey";
/** As `knowledge_create_thread` advertises it. */
const IDEMPOTENCY_KEY_SCHEMA = Object.freeze({ type: "string" as const, pattern: "^[A-Za-z0-9._:-]{1,128}$",
  description: "Optional. Reuse it to repeat the same request after an uncertain answer; a different request under the same key is a conflict." });

/** A generated, deeply frozen input schema: a strict object at the top level. */
export interface KnowledgeAttachmentToolInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, object>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
  readonly [keyword: string]: unknown;
}

/** One descriptor, compatible with an `OPERATIONS_MCP_TOOLS` entry. */
export interface KnowledgeAttachmentMcpTool {
  readonly name: `knowledge_${KnowledgeAttachmentName}`;
  readonly operation: `knowledge.${KnowledgeAttachmentName}`;
  readonly description: string;
  readonly inputSchema: KnowledgeAttachmentToolInputSchema;
}

const READ = "Requires attachments:read on the project; readable on an archived project.";
const TARGET = "The target is named by recordKind (thread, reply, task or memory) and recordId in the project.";
const MIB = 1024 * 1024;

/** One description per operation; the record type makes the list complete. */
const DESCRIPTIONS: Readonly<Record<KnowledgeAttachmentName, string>> = Object.freeze({
  attachments: `List the attachment metadata of one record, at most 100 rows per page. ${TARGET} Paged by limit and offset; follow nextOffset. ${READ}`,
  attachment_policy: `Read the attachment capacity policy of a project: limits, used, largestFileBytes, remaining and exceeded, counted over logical attachment records, not disk space. ${READ}`,
  check_attachment_batch: `Check a manifest before uploading it to one record: 1 to ${KNOWLEDGE_ATTACHMENT_MANIFEST_FILES} files with unique filenames, each with its decoded size and lowercase sha256. An entry may name the idempotencyKey of an earlier upload of yours to the same record, with its mediaType; keys are unique. Optional evidence declares a task's evidence bundle: recordKind task and evidence.taskId equal to recordId. The answer reports accepted, incoming, violations, replayedFiles and policy for the whole set and reserves no capacity. ${TARGET} The request is at most ${KNOWLEDGE_ATTACHMENT_BATCH_BYTES / MIB} MiB. Requires attachments:write and attachments:read on the project; an archived project refuses it.`,
  attachment: `Download one attachment by attachmentId: its metadata and its content as dataBase64. The answer is at most ${knowledgeAttachmentResponseBytes("attachment")} bytes. ${READ}`,
  create_attachment: `Upload one file to a record. filename: 1 to 255 characters without slash, backslash or control characters; mediaType: 1 to 255 characters; dataBase64: canonical padded base64 of at least one byte, at most ${KNOWLEDGE_ATTACHMENT_BASE64_CHARS} characters, no data URL; sha256, if given, must match the content. The installation policy bounds the file size and the project's bytes and records; check_attachment_batch reports each violation. ${TARGET} The request is at most ${KNOWLEDGE_ATTACHMENT_UPLOAD_BYTES} bytes. Requires attachments:write on the project; an archived project refuses it. Without idempotencyKey, repeating an uncertain call can create a second attachment and charge the quota again.`,
});

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const each of Object.values(value)) deepFreeze(each);
    Object.freeze(value);
  }
  return value;
}

function inputSchemaOf(name: KnowledgeAttachmentName): KnowledgeAttachmentToolInputSchema {
  const schema = { ...z.toJSONSchema(knowledgeAttachmentSchemas[name], { io: "input", target: "draft-2020-12", unrepresentable: "throw", cycles: "throw", reused: "inline" }) } as Record<string, unknown>;
  delete schema.$schema;
  const properties = schema.properties;
  if (schema.type !== "object" || schema.additionalProperties !== false || typeof properties !== "object" || properties === null || "$defs" in schema) {
    throw new TypeError(`Knowledge attachment schema is not a strict object: ${name}.`);
  }
  if (Object.prototype.hasOwnProperty.call(properties, IDEMPOTENCY_ARGUMENT)) throw new TypeError(`Knowledge attachment schema names the reserved key: ${name}.`);
  const advertised = isKnowledgeAttachmentWrite(name) ? { ...properties, [IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA } : { ...properties };
  return deepFreeze({ ...schema, properties: advertised }) as KnowledgeAttachmentToolInputSchema;
}

/** The five descriptors, sorted by operation ID (equivalently by name) and deeply frozen. */
export const KNOWLEDGE_ATTACHMENT_MCP_TOOLS: readonly KnowledgeAttachmentMcpTool[] = Object.freeze(
  [...knowledgeAttachmentNames].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).map((name): KnowledgeAttachmentMcpTool => Object.freeze({
    name: `knowledge_${name}` as const,
    operation: `knowledge.${name}` as const,
    description: DESCRIPTIONS[name],
    inputSchema: inputSchemaOf(name),
  })),
);
