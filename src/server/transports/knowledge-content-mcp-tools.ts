import { z } from "zod";
import {
  isKnowledgeContentWrite, KNOWLEDGE_CONTENT_BODY_BYTES, KNOWLEDGE_CONTENT_TAG_BYTES, KNOWLEDGE_CONTENT_TITLE_BYTES, knowledgeContentNames,
  knowledgeContentSchemas, type KnowledgeContentName,
} from "@/shared/contracts/knowledge-content";
import { TASK_STATE_MAX_BYTES } from "@/shared/contracts/knowledge-task-state";

/**
 * MCP descriptors of the Knowledge content family on `/mcp/operations`
 * (D3-2b; dispositions section 3.8, rows 7.1 to 7.12 and 7.15 to 7.29 of
 * section 5.7): one tool per name of `knowledgeContentNames`, without the
 * separately mounted `knowledge_create_thread`. The descriptors have the shape
 * of `OPERATIONS_MCP_TOOLS` entries, which include them; this module imports
 * nothing from `operations-mcp.ts`, so that inclusion cannot form a cycle.
 *
 * Each input schema is generated from the shared contract's strict schema by
 * zod's own JSON Schema generator (input side, draft 2020-12, everything
 * inline), the generator the SDK applies, for draft 7, to the legacy `/mcp`
 * Knowledge tools. Only the dialect URI is dropped, as on every other
 * descriptor; without it MCP reads draft 2020-12. A write adds the
 * transport's optional `idempotencyKey`, advertised exactly as on
 * `knowledge_create_thread`; the adapter removes it before the parse, and no
 * read advertises it.
 *
 * The schema only advertises the input: `parseKnowledgeContent` stays the one
 * validation on every transport. Bounds JSON Schema cannot state are the
 * parse's alone and are named in the descriptions where callers need them:
 * UTF-8 byte bounds of titles, bodies and tags, the task state's stored size,
 * unique blocker keys, resolved blocker fields and the http(s) scheme of a
 * link. A length bound in the parse counts the trimmed text in UTF-16 code
 * units; the advertised one counts the text as sent, in code points.
 */

/** The reserved top-level argument of a mutation tool, as `MCP_IDEMPOTENCY_ARGUMENT`. */
const IDEMPOTENCY_ARGUMENT = "idempotencyKey";
/** As `knowledge_create_thread` advertises it. */
const IDEMPOTENCY_KEY_SCHEMA = Object.freeze({ type: "string" as const, pattern: "^[A-Za-z0-9._:-]{1,128}$",
  description: "Optional. Reuse it to repeat the same request after an uncertain answer; a different request under the same key is a conflict." });

/** A generated, deeply frozen input schema: a strict object at the top level. */
export interface KnowledgeContentToolInputSchema {
  readonly type: "object";
  readonly properties: Readonly<Record<string, object>>;
  readonly required?: readonly string[];
  readonly additionalProperties: false;
  readonly [keyword: string]: unknown;
}

/** One descriptor, compatible with an `OPERATIONS_MCP_TOOLS` entry. */
export interface KnowledgeContentMcpTool {
  readonly name: `knowledge_${KnowledgeContentName}`;
  readonly operation: `knowledge.${KnowledgeContentName}`;
  /** An `M†` tool (dispositions 3.11): listed and dispatched for full authority only. */
  readonly fullAuthorityOnly?: true;
  readonly description: string;
  readonly inputSchema: KnowledgeContentToolInputSchema;
}

const READ = "Requires knowledge:read on the project.";
const WRITE = "Requires knowledge:write and knowledge:read on the project; an archived project refuses it.";
const PAGED = "Paged by limit and offset; follow nextOffset.";
const REVISION = "expectedRevision is the current revision; a changed revision is refused.";
const created = (record: string) => `Without idempotencyKey, repeating an uncertain call can create a second ${record}.`;
const CHANGED = "Without idempotencyKey, repeating an uncertain call is refused once the first one has changed the revision.";
const TITLE_BODY = `title and body are trimmed: 1 to ${KNOWLEDGE_CONTENT_TITLE_BYTES} and 1 to ${KNOWLEDGE_CONTENT_BODY_BYTES} UTF-8 bytes`;
const TASK_TEXT = `title and description are trimmed: 1 to ${KNOWLEDGE_CONTENT_TITLE_BYTES} and 1 to ${KNOWLEDGE_CONTENT_BODY_BYTES} UTF-8 bytes`;
const MEMORY_FIELDS = `${TITLE_BODY}; category is decision, question or note; tags: at most 20, each trimmed to 1 to ${KNOWLEDGE_CONTENT_TAG_BYTES} UTF-8 bytes; legacyId is an earlier identifier or null; sources: 1 to 20 citations in this project, each a thread, reply, task or memory at its revision, a labelled http(s) link, or a repository path at a 40-digit commit.`;
const SUPERSEDED = "includeSuperseded adds the superseded predecessors of this page's approved decisions, bounded to depth 8, 50 predecessors and 32 KiB; history never counts as a current decision or proposal.";

/** One description per operation; the record type makes the list complete. */
const DESCRIPTIONS: Readonly<Record<KnowledgeContentName, string>> = Object.freeze({
  memories: `List a project's memory summaries, most recently updated first. query filters by text; includeInactive adds archived and superseded memories. ${PAGED} ${READ}`,
  memory: `Read one memory with its sources, approval and supersession. ${READ}`,
  create_memory: `Create an unapproved memory. ${MEMORY_FIELDS} ${WRITE} ${created("memory")}`,
  update_memory: `Replace a memory's title, body, category, tags, legacyId and sources. ${MEMORY_FIELDS} ${REVISION} ${WRITE} ${CHANGED}`,
  approve_memory: `Approve a memory at its current revision (expectedRevision), recording the approver and the authentication method. Call it only on the owner's explicit instruction. Requires knowledge:approve and knowledge:read on the project and a fresh login; humans only; an archived project refuses it. Listed for full authority only. ${CHANGED}`,
  archive_memory: `Archive a memory; restore_memory reverses it. ${REVISION} ${WRITE} ${CHANGED}`,
  restore_memory: `Restore an archived memory. ${REVISION} ${WRITE} ${CHANGED}`,
  supersede_memory: `Mark a memory superseded by another memory of the same project. expectedRevision and replacementRevision are the current revisions of both; a changed one is refused. ${WRITE} ${CHANGED}`,
  search: `Search a project's threads, replies, tasks and memories. query filters by text; kind, status, tag and legacyId narrow it; includeInactive adds inactive records. ${PAGED} ${READ}`,
  task_context: `Read a bounded context page of a task: its scope, approved decisions, proposals, open questions and evidence, with a fingerprint. ${SUPERSEDED} ${PAGED} ${READ}`,
  check_context_export: `Check whether a task context fingerprint (64 lowercase hexadecimal digits) still matches the current records. Pass the limit, offset and includeSuperseded of the context or export it came from. ${READ}`,
  export_context: `Export a task context page as json or markdown, at most 256 KiB; request a smaller page if needed. ${SUPERSEDED} ${PAGED} Requires knowledge:export and knowledge:read on the project.`,
  threads: `List a project's threads. query filters by text. ${PAGED} ${READ}`,
  reply: `Read one reply. ${READ}`,
  thread: `Read one thread. ${READ}`,
  replies: `List a thread's replies in order. targetReplyId selects the page that holds that reply; targetFound says whether it was found. ${PAGED} ${READ}`,
  tasks: `List a project's tasks with their counts. query filters by text; status, priority and activeOnly narrow it. ${PAGED} ${READ}`,
  task: `Read one task. ${READ}`,
  relations: `List the relations of one record, named by recordKind and recordId, with each destination's title. ${PAGED} ${READ}`,
  history: `List the change history of one record, named by recordKind and recordId. includeComparison adds memory snapshots before and after each change where they can be verified. ${PAGED} ${READ}`,
  create_reply: `Add a reply to a thread. body is trimmed: 1 to ${KNOWLEDGE_CONTENT_BODY_BYTES} UTF-8 bytes. ${WRITE} ${created("reply")}`,
  create_task: `Create an open task; priority is now, next or later (later when absent). ${TASK_TEXT}. ${WRITE} ${created("task")}`,
  task_from_thread: `Create an open task with a derived_from relation to a thread; priority is now, next or later (later when absent). ${TASK_TEXT}. ${WRITE} ${created("task")}`,
  update_task: `Replace a task's title, description, priority and status. ${TASK_TEXT}. ${REVISION} ${WRITE} ${CHANGED}`,
  task_state: `Read a task's recorded current state with a deterministic assessment: freshness since it was written, conflicts, unsourced claims, owner-consent tier and evidence presence. Nothing is generated: a missing state stays missing. replyThreadIds lists the thread of each cited reply. ${READ}`,
  update_task_state: `Record a task's current state at its current revision (expectedRevision): it replaces the previous state, which stays in the task history, and advances the task revision. outcome, blockers, nextStep, ownerDecision and each delivery stage (merge, ci, review, evidence, deploy) are known, explicitly none or not applicable, or {known:false}; blocker keys are unique; the state is at most ${TASK_STATE_MAX_BYTES / 1024} KiB as JSON. status optionally changes the task status in the same write. Consent is never written: a recorded ownerDecision only points to a decision memory. ${WRITE} ${CHANGED}`,
});

/** `approve_memory` is `agents: false` with a fresh login: an `M†` tool. */
const FULL_AUTHORITY_ONLY: ReadonlySet<KnowledgeContentName> = new Set<KnowledgeContentName>(["approve_memory"]);

function deepFreeze<T>(value: T): T {
  if (typeof value === "object" && value !== null && !Object.isFrozen(value)) {
    for (const each of Object.values(value)) deepFreeze(each);
    Object.freeze(value);
  }
  return value;
}

function inputSchemaOf(name: KnowledgeContentName): KnowledgeContentToolInputSchema {
  const schema = { ...z.toJSONSchema(knowledgeContentSchemas[name], { io: "input", target: "draft-2020-12", unrepresentable: "throw", cycles: "throw", reused: "inline" }) } as Record<string, unknown>;
  delete schema.$schema;
  const properties = schema.properties;
  if (schema.type !== "object" || schema.additionalProperties !== false || typeof properties !== "object" || properties === null || "$defs" in schema) {
    throw new TypeError(`Knowledge content schema is not a strict object: ${name}.`);
  }
  if (Object.prototype.hasOwnProperty.call(properties, IDEMPOTENCY_ARGUMENT)) throw new TypeError(`Knowledge content schema names the reserved key: ${name}.`);
  const advertised = isKnowledgeContentWrite(name) ? { ...properties, [IDEMPOTENCY_ARGUMENT]: IDEMPOTENCY_KEY_SCHEMA } : { ...properties };
  return deepFreeze({ ...schema, properties: advertised }) as KnowledgeContentToolInputSchema;
}

/**
 * The 26 descriptors, sorted by operation ID (equivalently by name) and
 * deeply frozen. Only `knowledge_approve_memory` is `fullAuthorityOnly`.
 */
export const KNOWLEDGE_CONTENT_MCP_TOOLS: readonly KnowledgeContentMcpTool[] = Object.freeze(
  [...knowledgeContentNames].sort((left, right) => (left < right ? -1 : left > right ? 1 : 0)).map((name): KnowledgeContentMcpTool => Object.freeze({
    name: `knowledge_${name}` as const,
    operation: `knowledge.${name}` as const,
    ...(FULL_AUTHORITY_ONLY.has(name) ? { fullAuthorityOnly: true as const } : {}),
    description: DESCRIPTIONS[name],
    inputSchema: inputSchemaOf(name),
  })),
);
