import { z } from "zod";
import { knowledgeSchemas } from "./knowledge";
import { TASK_STATE_MAX_BYTES, taskStateInputSchema } from "./knowledge-task-state";

/**
 * Input contract of the Knowledge content family on the operations surface
 * (D3-2; dispositions section 3.8, rows 7.1 to 7.12 and 7.15 to 7.29 of
 * section 5.7). Unmounted and browser-safe: it imports no operation,
 * controller or Node code. `knowledge.create_thread` (row 7.23) is mounted
 * with its own parser in `knowledge-writes.ts` and is not part of this list.
 *
 * Each schema reuses the fields of the legacy `knowledgeSchemas` entry of the
 * same name, which stays unchanged, and differs from it in this way only:
 *
 * - No `idempotencyKey`: the transports carry the key beside the input.
 * - `projectId` is exact and untrimmed, in the contract's project ID grammar.
 * - Record IDs (`memoryId`, `taskId`, `threadId`, ...) are exact and
 *   untrimmed in the grammar imports may store: 1 to 160 UTF-16 code units,
 *   not blank. Nested IDs inside sources and task states keep the legacy
 *   trimmed form, as do the search filters.
 * - On writes, the top-level texts (title, body, description, tags) are
 *   trimmed and bounded in UTF-8 bytes, as `knowledge.create_thread` does; a
 *   body or description is also bounded in its JSON string form. A task state
 *   is bounded by the 16 KiB its stored form may use, and a whole write input
 *   by `KNOWLEDGE_CONTENT_WRITE_JSON_BYTES`, keeping the retained record and
 *   the released result below their 256 KiB bounds.
 *
 * `parseKnowledgeContent` copies the raw input once, bounded, into plain JSON
 * data before any schema sees it: only plain objects and dense arrays, own
 * enumerable data properties, string keys other than `__proto__`, well-formed
 * strings, finite numbers, booleans and `null`. Each property is read once,
 * so a proxy or getter cannot answer differently later. Every refusal is the
 * same plain `Error`; the operation layer owns the public error.
 */

/** The contract's project ID grammar (`operations.ts`), exact and untrimmed. */
const PROJECT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** A lone surrogate: text that does not survive UTF-8 storage. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

/** Trimmed title of a memory or task, UTF-8 bytes, as `knowledge.create_thread`. */
export const KNOWLEDGE_CONTENT_TITLE_BYTES = 200;
/** Trimmed body of a memory or reply, or description of a task, UTF-8 bytes, as `knowledge.create_thread`. */
export const KNOWLEDGE_CONTENT_BODY_BYTES = 65_536;
/** The body's or description's JSON string form in UTF-8 bytes, as `knowledge.create_thread`. */
export const KNOWLEDGE_CONTENT_BODY_JSON_BYTES = 192 * 1024;
/** One trimmed memory tag, UTF-8 bytes. */
export const KNOWLEDGE_CONTENT_TAG_BYTES = 80;
/** The parsed input of one write as JSON, UTF-8 bytes. */
export const KNOWLEDGE_CONTENT_WRITE_JSON_BYTES = 224 * 1024;
/** Raw input bounds, applied while copying and before any schema runs. */
export const KNOWLEDGE_CONTENT_MAX_DEPTH = 8;
export const KNOWLEDGE_CONTENT_MAX_NODES = 4096;
/** UTF-16 code units of all strings and keys of one raw input. */
export const KNOWLEDGE_CONTENT_MAX_TEXT_UNITS = 512 * 1024;
/** The message of every refusal. */
export const KNOWLEDGE_CONTENT_INVALID_INPUT = "invalid_knowledge_content";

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
const jsonBytes = (value: unknown): number => utf8Bytes(JSON.stringify(value));

const projectId = z.string().regex(PROJECT_ID);
const recordId = z.string().min(1).max(160).regex(/\S/);
const revision = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);
/** Trimmed text of 1 to `maximum` UTF-8 bytes. */
const storedText = (maximum: number) => z.string().trim().refine(value => {
  const bytes = utf8Bytes(value);
  return bytes >= 1 && bytes <= maximum;
});
const title = storedText(KNOWLEDGE_CONTENT_TITLE_BYTES);
const body = storedText(KNOWLEDGE_CONTENT_BODY_BYTES).refine(value => jsonBytes(value) <= KNOWLEDGE_CONTENT_BODY_JSON_BYTES);
const tags = z.array(storedText(KNOWLEDGE_CONTENT_TAG_BYTES)).max(20);
const state = taskStateInputSchema.refine(value => jsonBytes(value) <= TASK_STATE_MAX_BYTES);
const project = { projectId };
const memoryChange = { ...project, memoryId: recordId, expectedRevision: revision };
const noKey = { idempotencyKey: true } as const;

/** Suffix-keyed strict schemas, in the matrix's row order. */
export const knowledgeContentSchemas = Object.freeze({
  memories: knowledgeSchemas.memories.extend(project),
  memory: knowledgeSchemas.memory.extend({ ...project, memoryId: recordId }),
  create_memory: knowledgeSchemas.create_memory.omit(noKey).extend({ ...project, title, body, tags }),
  update_memory: knowledgeSchemas.update_memory.omit(noKey).extend({ ...memoryChange, title, body, tags }),
  approve_memory: knowledgeSchemas.approve_memory.omit(noKey).extend(memoryChange),
  archive_memory: knowledgeSchemas.archive_memory.omit(noKey).extend(memoryChange),
  restore_memory: knowledgeSchemas.restore_memory.omit(noKey).extend(memoryChange),
  supersede_memory: knowledgeSchemas.supersede_memory.omit(noKey).extend({ ...memoryChange, replacementId: recordId, replacementRevision: revision }),
  search: knowledgeSchemas.search.extend(project),
  task_context: knowledgeSchemas.task_context.extend({ ...project, taskId: recordId }),
  check_context_export: knowledgeSchemas.check_context_export.extend({ ...project, taskId: recordId }),
  export_context: knowledgeSchemas.export_context.extend({ ...project, taskId: recordId }),
  threads: knowledgeSchemas.threads.extend(project),
  reply: knowledgeSchemas.reply.extend({ ...project, replyId: recordId }),
  thread: knowledgeSchemas.thread.extend({ ...project, threadId: recordId }),
  replies: knowledgeSchemas.replies.extend({ ...project, threadId: recordId, targetReplyId: recordId.optional() }),
  tasks: knowledgeSchemas.tasks.extend(project),
  task: knowledgeSchemas.task.extend({ ...project, taskId: recordId }),
  relations: knowledgeSchemas.relations.extend({ ...project, recordId }),
  history: knowledgeSchemas.history.extend({ ...project, recordId }),
  create_reply: knowledgeSchemas.create_reply.omit(noKey).extend({ ...project, threadId: recordId, body }),
  create_task: knowledgeSchemas.create_task.omit(noKey).extend({ ...project, title, description: body }),
  task_from_thread: knowledgeSchemas.task_from_thread.omit(noKey).extend({ ...project, threadId: recordId, title, description: body }),
  update_task: knowledgeSchemas.update_task.omit(noKey).extend({ ...project, taskId: recordId, expectedRevision: revision, title, description: body }),
  task_state: knowledgeSchemas.task_state.extend({ ...project, taskId: recordId }),
  update_task_state: knowledgeSchemas.update_task_state.omit(noKey).extend({ ...project, taskId: recordId, expectedRevision: revision, state }),
});

export type KnowledgeContentName = keyof typeof knowledgeContentSchemas;
export type KnowledgeContentInput<N extends KnowledgeContentName> = z.output<(typeof knowledgeContentSchemas)[N]>;
export type KnowledgeContentRequest = { [K in KnowledgeContentName]: { operation: K; input: KnowledgeContentInput<K> } }[KnowledgeContentName];

/** The exact allowlist, in the matrix's row order. */
export const knowledgeContentNames: readonly KnowledgeContentName[] = Object.freeze([
  "memories", "memory", "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "search", "task_context", "check_context_export", "export_context",
  "threads", "reply", "thread", "replies", "tasks", "task", "relations", "history",
  "create_reply", "create_task", "task_from_thread", "update_task", "task_state", "update_task_state",
] as const);

const WRITES: ReadonlySet<string> = new Set<KnowledgeContentName>([
  "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "create_reply", "create_task", "task_from_thread", "update_task", "update_task_state",
]);

const known = (name: unknown): name is KnowledgeContentName =>
  typeof name === "string" && Object.prototype.hasOwnProperty.call(knowledgeContentSchemas, name);

/** Whether the operation is a retained mutation. Throws for a name outside the allowlist. */
export function isKnowledgeContentWrite(name: KnowledgeContentName): boolean {
  if (!known(name)) throw new TypeError("Unknown Knowledge content operation.");
  return WRITES.has(name);
}

const refusal = () => new Error(KNOWLEDGE_CONTENT_INVALID_INPUT);

interface Budget { nodes: number; units: number }

function text(value: string, budget: Budget): string {
  budget.units += value.length;
  if (budget.units > KNOWLEDGE_CONTENT_MAX_TEXT_UNITS || ILL_FORMED.test(value)) throw refusal();
  return value;
}

/** A fresh plain-data copy; objects get a null prototype so no inherited field reaches a schema. */
function copy(value: unknown, depth: number, budget: Budget): unknown {
  if (++budget.nodes > KNOWLEDGE_CONTENT_MAX_NODES) throw refusal();
  if (value === null || typeof value === "boolean") return value;
  if (typeof value === "string") return text(value, budget);
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw refusal();
    return value === 0 ? 0 : value;
  }
  if (typeof value !== "object" || depth >= KNOWLEDGE_CONTENT_MAX_DEPTH) throw refusal();
  const remaining = KNOWLEDGE_CONTENT_MAX_NODES - budget.nodes;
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
 * data (an absent field is absent, never `undefined`). Throws a plain `Error`
 * with `KNOWLEDGE_CONTENT_INVALID_INPUT` for any refusal, unknown names
 * included; nothing about the input reaches the message.
 */
export function parseKnowledgeContent(name: KnowledgeContentName, raw: unknown): KnowledgeContentRequest {
  if (!known(name)) throw refusal();
  let data: unknown;
  try {
    const plain = copy(raw, 0, { nodes: 0, units: 0 });
    if (typeof plain !== "object" || plain === null || Array.isArray(plain)) throw refusal();
    const schema: z.ZodType = knowledgeContentSchemas[name];
    const parsed = schema.safeParse(plain);
    if (!parsed.success) throw refusal();
    data = parsed.data;
    if (WRITES.has(name) && jsonBytes(data) > KNOWLEDGE_CONTENT_WRITE_JSON_BYTES) throw refusal();
  } catch {
    throw refusal();
  }
  return { operation: name, input: data } as KnowledgeContentRequest;
}
