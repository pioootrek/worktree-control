import { types } from "node:util";
import { z } from "zod";
import type { KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import { knowledgeSourceHref } from "@/shared/contracts/knowledge-links";
import { knowledgeMarkdownId, knowledgeMarkdownLinkTarget } from "@/shared/contracts/knowledge-markdown";
import type { KnowledgeContextMemory, KnowledgeMemory, KnowledgeSearchHit, KnowledgeSource, KnowledgeSourceState, KnowledgeTaskContext } from "@/shared/contracts/knowledge-memory";
import { projectId as contractProjectId, type ProjectId } from "@/shared/contracts/operations";
import { OperationError } from "./errors";
import { knowledgeRecordAddress, type KnowledgeRecordRefKind } from "./knowledge-record";
import { serializeRelease } from "./release";
import type { ResolvedResources } from "./requirements";

/**
 * Release projection of the twelve memory, search and context operations of
 * the Knowledge content family (D3-2; dispositions section 3.8, rows 7.1 to
 * 7.12 of section 5.7). The results are those of `runMemoryContent`
 * (`modules/knowledge/knowledge-memory-service.ts`): the legacy DTOs for
 * reads, `{ value }` with the stored memory for writes.
 *
 * The runner calls {@link projectMemoryResult} on a write's candidate before
 * the commit point, on release and on replay; it is pure and deterministic.
 * The value is first copied by the strict release serializer (no accessors,
 * proxies, `toJSON`, class instances, cycles or non-JSON data), then checked
 * against exact allowlists at every level, with the legacy bounds, and
 * returned unchanged: no field is renamed, trimmed or reordered, and prose is
 * never rewritten.
 *
 * Every row must belong to the resolved project, and every named record must
 * be the resolved one: the memory of a memory read or write, both memories of
 * a replacement, and the task of a context. Links inside the result must point
 * into that project only, including those in a JSON or Markdown export. Any
 * fault throws `internal`/`invalid_projection`; nothing about the value
 * reaches the error.
 */

const MEMORY_OPERATIONS = Object.freeze([
  "memories", "memory", "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "search", "task_context", "check_context_export", "export_context",
] as const);
type MemoryOperation = typeof MEMORY_OPERATIONS[number];
type WriteOperation = "create_memory" | "update_memory" | "approve_memory" | "archive_memory" | "restore_memory" | "supersede_memory";

/** The response bound of a task context and an export (legacy `limit_exceeded` above it). */
export const KNOWLEDGE_CONTEXT_MAX_BYTES = 262_144;
/** The bounds a supersession history states and keeps (dispositions: depth 8, 50 predecessors, 32 KiB). */
export const KNOWLEDGE_HISTORY_MAX_DEPTH = 8;
export const KNOWLEDGE_HISTORY_MAX_ITEMS = 50;
export const KNOWLEDGE_HISTORY_MAX_BYTES = 32_768;

const MEMORY_KEYS = Object.freeze(["id", "projectId", "title", "body", "reading", "category", "tags", "legacyId", "sources", "status",
  "supersededBy", "approval", "revision", "createdBy", "createdAt", "updatedAt"] as const);
const PAGE_KEYS = Object.freeze(["items", "nextOffset"] as const);
const WRITE_KEYS = Object.freeze(["value"] as const);
const CONTEXT_KEYS = Object.freeze(["formatVersion", "generatedAt", "projectId", "task", "taskHref", "page", "scope", "scopeTruncated",
  "decisions", "proposals", "openQuestions", "evidence", "supersessionHistory", "nextOffset", "fingerprint"] as const);
const CHECK_KEYS = Object.freeze(["current", "fingerprint", "generatedAt"] as const);
const EXPORT_KEYS = Object.freeze(["formatVersion", "generatedAt", "projectId", "taskId", "fingerprint", "format", "content", "nextOffset"] as const);

const PUBLIC_KEYS: Readonly<Record<MemoryOperation, readonly string[]>> = Object.freeze(Object.assign(Object.create(null) as Record<MemoryOperation, readonly string[]>, {
  memories: PAGE_KEYS, memory: MEMORY_KEYS,
  create_memory: WRITE_KEYS, update_memory: WRITE_KEYS, approve_memory: WRITE_KEYS, archive_memory: WRITE_KEYS, restore_memory: WRITE_KEYS, supersede_memory: WRITE_KEYS,
  search: PAGE_KEYS, task_context: CONTEXT_KEYS, check_context_export: CHECK_KEYS, export_context: EXPORT_KEYS,
}));

const fail = () => new OperationError("internal", "invalid_projection");
const isMemoryOperation = (name: unknown): name is MemoryOperation => typeof name === "string" && (MEMORY_OPERATIONS as readonly string[]).includes(name);

/** The exact top-level keys a result of `name` may carry. Throws `internal`/`invalid_projection` outside the twelve operations. */
export function memoryPublicKeys(name: KnowledgeContentName): readonly string[] {
  if (!isMemoryOperation(name)) throw fail();
  return PUBLIC_KEYS[name];
}

// ---------------------------------------------------------------------------
// Shapes. Bounds are the widest a stored or imported record may legitimately
// have (legacy schemas, the transfer schema and the Hub importer), in UTF-16
// code units. No schema transforms: each only checks the serialized copy.
// ---------------------------------------------------------------------------

const recordId = z.string().min(1).max(160);
const revision = z.number().int().min(1);
const offset = z.number().int().min(0);
const timestamp = z.string().min(1).max(64).refine(value => !Number.isNaN(Date.parse(value)));
const fingerprint = z.string().regex(/^[a-f0-9]{64}$/);
const href = z.string().max(4096);
const httpUrl = z.string().min(1).max(2048).refine(value => {
  if (!/^https?:\/\//i.test(value)) return false;
  try { new URL(value); return true; } catch { return false; }
});

const source = z.union([
  z.strictObject({ kind: z.enum(["thread", "reply", "task", "memory"]), id: recordId, revision }),
  z.strictObject({ kind: z.literal("external"), label: z.string().min(1).max(200), url: httpUrl }),
  z.strictObject({ kind: z.literal("repository"), sourceId: recordId, repository: z.string().min(1).max(4096), commit: z.string().regex(/^[a-f0-9]{40}$/), path: z.string().min(1).max(4096) }),
]);
/** The presentation hint of an imported note; its summary is at most 2000 code points. */
const reading = z.strictObject({ kind: z.literal("imported-note"), bodyFormat: z.enum(["text", "metadata", "manifest"]), summary: z.string().max(4000).nullable() });
const summaryShape = {
  id: recordId, projectId: z.string(), title: z.string().min(1).max(200), category: z.enum(["decision", "question", "note"]),
  // Imported notes keep up to 100 tags of up to 100 code units, empty ones included.
  tags: z.array(z.string().max(100)).max(100), legacyId: z.string().max(160).nullable(),
  status: z.enum(["active", "archived", "superseded"]), supersededBy: z.strictObject({ id: recordId, revision }).nullable(),
  approval: z.strictObject({ revision, principalId: recordId, approvedAt: timestamp }).nullable(),
  revision, createdBy: recordId, createdAt: timestamp, updatedAt: timestamp,
};
const memoryShape = { ...summaryShape, body: z.string().min(1).max(65_536), sources: z.array(source).max(100) };
/** A read memory: an imported note may carry its reading. */
const readMemory = z.strictObject({ ...memoryShape, reading: reading.optional() });
/** A written memory: the candidate and the stored row never carry a reading. */
const writtenMemory = z.strictObject(memoryShape);
const memorySummary = z.strictObject({ ...summaryShape, reading: reading.optional() });
const page = <T extends z.ZodType>(item: T) => z.strictObject({ items: z.array(item).max(100), nextOffset: offset.nullable() });

const sourceState = z.strictObject({ href, source, currentRevision: revision.nullable(), stale: z.boolean(), inactive: z.boolean() });
/** A context memory: a summary without a reading, its link and a 1200 code point excerpt. */
const contextMemory = z.strictObject({ ...summaryShape, href, excerpt: z.string().max(2400), bodyTruncated: z.boolean(), sourceStates: z.array(sourceState).max(100) });
const taskSummary = z.strictObject({
  id: recordId, projectId: z.string(), title: z.string().min(1).max(200), status: z.enum(["open", "in_progress", "blocked", "done", "archived"]),
  priority: z.enum(["now", "next", "later"]), revision, createdBy: recordId, createdAt: timestamp, updatedAt: timestamp,
});
const history = z.strictObject({
  maxDepth: z.literal(KNOWLEDGE_HISTORY_MAX_DEPTH), maxItems: z.literal(KNOWLEDGE_HISTORY_MAX_ITEMS), maxBytes: z.literal(KNOWLEDGE_HISTORY_MAX_BYTES),
  truncated: z.boolean(),
  chains: z.array(z.strictObject({ decisionId: recordId, predecessors: z.array(contextMemory).max(KNOWLEDGE_HISTORY_MAX_ITEMS), truncated: z.boolean() })).max(100),
});
const taskContext = z.strictObject({
  formatVersion: z.literal(1), generatedAt: timestamp, projectId: z.string(), task: taskSummary, taskHref: href,
  page: z.strictObject({ limit: z.number().int().min(1).max(100), offset: z.number().int().min(0).max(1_000_000) }),
  // 4000 code points of the task description.
  scope: z.string().max(8000), scopeTruncated: z.boolean(),
  decisions: z.array(contextMemory).max(100), proposals: z.array(contextMemory).max(100), openQuestions: z.array(contextMemory).max(100),
  evidence: z.array(sourceState).max(100), supersessionHistory: history.optional(), nextOffset: offset.nullable(), fingerprint,
});
const searchHit = z.strictObject({
  id: recordId, projectId: z.string(), kind: z.enum(["thread", "reply", "task", "memory"]), title: z.string().min(1).max(200),
  // Usually 180 code points; a long match of combined graphemes widens it, never past the body and two ellipses.
  excerpt: z.string().max(65_538), matchSource: z.enum(["body", "title", "metadata"]).optional(), reading: reading.optional(),
  revision, status: z.string(), updatedAt: timestamp, threadId: recordId.nullable(),
});
const checkResult = z.strictObject({ current: z.boolean(), fingerprint, generatedAt: timestamp });
const exportResult = z.strictObject({
  formatVersion: z.literal(1), generatedAt: timestamp, projectId: z.string(), taskId: recordId, fingerprint,
  format: z.enum(["json", "markdown"]), content: z.string(), nextOffset: offset.nullable(),
});

/** Checks the serialized copy against `schema`; the copy itself is what is released. */
function check<T>(schema: z.ZodType, value: unknown): T {
  if (!schema.safeParse(value).success) throw fail();
  return value as T;
}
const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");
const ensure = (condition: boolean) => { if (!condition) throw fail(); };

// ---------------------------------------------------------------------------
// Resources: the project and the named records the runner resolved.
// ---------------------------------------------------------------------------

interface Scope { readonly project: ProjectId; readonly record: string | null; readonly replacement: string | null }
type Slot = "required" | "absent";

const RECORD_SLOTS: Readonly<Record<MemoryOperation, { kind: KnowledgeRecordRefKind; record: Slot; replacement: Slot }>> = Object.freeze(Object.assign(Object.create(null) as Record<MemoryOperation, { kind: KnowledgeRecordRefKind; record: Slot; replacement: Slot }>, {
  memories: { kind: "memory", record: "absent", replacement: "absent" },
  memory: { kind: "memory", record: "required", replacement: "absent" },
  create_memory: { kind: "memory", record: "absent", replacement: "absent" },
  update_memory: { kind: "memory", record: "required", replacement: "absent" },
  approve_memory: { kind: "memory", record: "required", replacement: "absent" },
  archive_memory: { kind: "memory", record: "required", replacement: "absent" },
  restore_memory: { kind: "memory", record: "required", replacement: "absent" },
  supersede_memory: { kind: "memory", record: "required", replacement: "required" },
  search: { kind: "memory", record: "absent", replacement: "absent" },
  task_context: { kind: "task", record: "required", replacement: "absent" },
  // The contract and the operation require the task of both: a missing task slot is refused, never treated as project-wide.
  check_context_export: { kind: "task", record: "required", replacement: "absent" },
  export_context: { kind: "task", record: "required", replacement: "absent" },
}));

/** A plain copy of one resolved slot, or `undefined` when the slot is absent. */
function slot(resources: unknown, name: string): Record<string, unknown> | undefined {
  const descriptor = Object.getOwnPropertyDescriptor(resources, name);
  if (descriptor === undefined) return undefined;
  if (!("value" in descriptor)) throw fail();
  const value = serializeRelease(descriptor.value);
  if (typeof value !== "object" || value === null || Array.isArray(value)) throw fail();
  return value as Record<string, unknown>;
}

function refOf(resolved: Record<string, unknown>, kind: string): string {
  const ref = resolved.ref;
  if (typeof ref !== "object" || ref === null || Array.isArray(ref)) throw fail();
  const { kind: refKind, id } = ref as Record<string, unknown>;
  if (refKind !== kind || typeof id !== "string") throw fail();
  return id;
}

/** The record ID a `knowledge_record` slot resolved to, in `project` and of `kind`. */
function recordOf(resolved: Record<string, unknown>, project: ProjectId, kind: KnowledgeRecordRefKind): string {
  const address = knowledgeRecordAddress(refOf(resolved, "knowledge_record"));
  if (address === null || address.projectId !== project || address.kind !== kind || resolved.projectId !== project) throw fail();
  return address.id;
}

function scopeOf(name: MemoryOperation, resources: ResolvedResources): Scope {
  if (typeof resources !== "object" || resources === null || types.isProxy(resources)) throw fail();
  for (const key of Reflect.ownKeys(resources)) {
    if (key !== "project" && key !== "record" && key !== "replacement") throw fail();
  }
  const resolvedProject = slot(resources, "project");
  if (resolvedProject === undefined) throw fail();
  const project = contractProjectId(refOf(resolvedProject, "project"));
  if (resolvedProject.projectId !== project) throw fail();
  const rule = RECORD_SLOTS[name];
  const named = (slotName: "record" | "replacement", presence: Slot): string | null => {
    const resolved = slot(resources, slotName);
    if (resolved === undefined) { ensure(presence !== "required"); return null; }
    ensure(presence !== "absent");
    return recordOf(resolved, project, rule.kind);
  };
  const record = named("record", rule.record);
  const replacement = named("replacement", rule.replacement);
  ensure(replacement === null || replacement !== record);
  return Object.freeze({ project, record, replacement });
}

// ---------------------------------------------------------------------------
// Links: every link a result carries points into the resolved project.
// ---------------------------------------------------------------------------

/** The link of a cited source, as `knowledgeSourceHref` builds it for `project`. */
function sourceHrefValid(project: ProjectId, value: KnowledgeSource, link: string): boolean {
  if (value.kind !== "reply") return link === knowledgeSourceHref(project, value);
  // A reply links through its thread, or nowhere when the reply is missing.
  if (link === "") return true;
  const prefix = `?view=knowledge&knowledgeProject=${encodeURIComponent(project)}&knowledgeTab=discussions&record=`;
  const suffix = `&reply=${encodeURIComponent(value.id)}`;
  if (link.length <= prefix.length + suffix.length || !link.startsWith(prefix) || !link.endsWith(suffix)) return false;
  const thread = decodeURIComponent(link.slice(prefix.length, link.length - suffix.length));
  return thread.length >= 1 && thread.length <= 160 && link === knowledgeSourceHref(project, value, thread);
}

function checkSourceState(project: ProjectId, state: KnowledgeSourceState): void {
  ensure(sourceHrefValid(project, state.source, state.href));
  // External and repository citations name no record of the project.
  if (state.source.kind === "external" || state.source.kind === "repository") ensure(state.currentRevision === null && !state.stale && !state.inactive);
}

const memoryHref = (project: ProjectId, memory: { id: string; revision: number }) => knowledgeSourceHref(project, { kind: "memory", id: memory.id, revision: memory.revision });

function checkContextMemory(project: ProjectId, memory: KnowledgeContextMemory): void {
  ensure(memory.projectId === project && memory.href === memoryHref(project, memory));
  for (const state of memory.sourceStates) checkSourceState(project, state);
}

// ---------------------------------------------------------------------------
// Results.
// ---------------------------------------------------------------------------

function projectMemory(value: unknown, scope: Scope): void {
  const memory = check<KnowledgeMemory>(readMemory, value);
  ensure(memory.projectId === scope.project && memory.id === scope.record);
}

function projectMemories(value: unknown, scope: Scope): void {
  const result = check<{ items: KnowledgeMemory[] }>(page(memorySummary), value);
  const seen = new Set<string>();
  for (const item of result.items) {
    ensure(item.projectId === scope.project && !seen.has(item.id));
    seen.add(item.id);
  }
}

const SEARCH_STATUSES: Readonly<Record<KnowledgeSearchHit["kind"], readonly string[]>> = Object.freeze({
  thread: ["active"], reply: ["active"], task: ["open", "in_progress", "blocked", "done", "archived"], memory: ["active", "archived", "superseded"],
});

function projectSearch(value: unknown, scope: Scope): void {
  const result = check<{ items: KnowledgeSearchHit[] }>(page(searchHit), value);
  const seen = new Set<string>();
  for (const hit of result.items) {
    const key = `${hit.kind}\u0000${hit.id}`;
    ensure(hit.projectId === scope.project && !seen.has(key) && SEARCH_STATUSES[hit.kind].includes(hit.status));
    // Only a reply belongs to a thread, and only a memory has a reading.
    ensure((hit.kind === "reply") === (hit.threadId !== null) && (hit.kind === "memory" || hit.reading === undefined));
    seen.add(key);
  }
}

function projectWrite(name: WriteOperation, value: unknown, scope: Scope): void {
  const { value: memory } = check<{ value: KnowledgeMemory }>(z.strictObject({ value: writtenMemory }), value);
  ensure(memory.projectId === scope.project);
  if (name === "create_memory") {
    ensure(memory.revision === 1 && memory.status === "active" && memory.approval === null && memory.supersededBy === null);
    return;
  }
  ensure(memory.id === scope.record && memory.revision > 1);
  switch (name) {
    case "update_memory": case "restore_memory":
      ensure(memory.status === "active" && memory.approval === null && memory.supersededBy === null); break;
    case "approve_memory":
      ensure(memory.status === "active" && memory.approval?.revision === memory.revision && memory.supersededBy === null); break;
    case "archive_memory":
      ensure(memory.status === "archived" && memory.approval === null && memory.supersededBy === null); break;
    case "supersede_memory":
      // The approval of the superseded revision is kept.
      ensure(memory.status === "superseded" && memory.supersededBy?.id === scope.replacement); break;
  }
}

function checkHistory(project: ProjectId, context: KnowledgeTaskContext): void {
  const value = context.supersessionHistory;
  if (value === undefined) return;
  ensure(bytes(value) <= KNOWLEDGE_HISTORY_MAX_BYTES);
  const decisions = new Set(context.decisions.map(item => item.id));
  const chains = new Set<string>();
  let items = 0;
  for (const chain of value.chains) {
    ensure(decisions.has(chain.decisionId) && !chains.has(chain.decisionId));
    chains.add(chain.decisionId);
    // Breadth-first order: each predecessor names one already listed (or the decision) as its replacement.
    const depth = new Map([[chain.decisionId, 0]]);
    for (const predecessor of chain.predecessors) {
      checkContextMemory(project, predecessor);
      const parent = predecessor.supersededBy === null ? undefined : depth.get(predecessor.supersededBy.id);
      if (parent === undefined) throw fail();
      ensure(predecessor.status === "superseded" && !depth.has(predecessor.id) && parent + 1 <= KNOWLEDGE_HISTORY_MAX_DEPTH);
      depth.set(predecessor.id, parent + 1);
      items++;
    }
  }
  ensure(items <= KNOWLEDGE_HISTORY_MAX_ITEMS);
}

/** A task context of `project`, for `task` when a task was named. */
function checkTaskContext(value: unknown, project: ProjectId, task: string | null): KnowledgeTaskContext {
  const context = check<KnowledgeTaskContext>(taskContext, value);
  ensure(context.projectId === project && context.task.projectId === project && (task === null || context.task.id === task));
  ensure(context.taskHref === knowledgeSourceHref(project, { kind: "task", id: context.task.id, revision: context.task.revision }));
  ensure(context.decisions.length + context.proposals.length + context.openQuestions.length <= context.page.limit);
  ensure(context.nextOffset === null || context.nextOffset > context.page.offset);
  const seen = new Set<string>();
  const group = (items: KnowledgeContextMemory[], belongs: (item: KnowledgeContextMemory) => boolean) => {
    for (const item of items) {
      checkContextMemory(project, item);
      ensure(belongs(item) && !seen.has(item.id));
      seen.add(item.id);
    }
  };
  const approvedDecision = (item: KnowledgeContextMemory) => item.category === "decision" && item.approval?.revision === item.revision;
  group(context.decisions, approvedDecision);
  group(context.proposals, item => item.category !== "question" && !approvedDecision(item));
  group(context.openQuestions, item => item.category === "question");
  for (const state of context.evidence) checkSourceState(project, state);
  checkHistory(project, context);
  ensure(bytes(context) <= KNOWLEDGE_CONTEXT_MAX_BYTES);
  return context;
}

function projectContext(value: unknown, scope: Scope): void {
  checkTaskContext(value, scope.project, scope.record);
}

function projectCheck(value: unknown, scope: Scope): void {
  ensure(scope.record !== null);
  check(checkResult, value);
}

/** The characters `quote` escapes with a backslash in a Markdown export. */
const QUOTE_ESCAPED = new Set("\\`*_{}[]()#+.!|~-");

/**
 * A quoted line exactly as the export's `quote` writes it: `> `, then text in
 * which every markup character is backslash-escaped and every `&`, `<` and `>`
 * is an entity. Such a line holds no Markdown link or reference, HTML tag or
 * `<…>` autolink. A renderer with extended autolinks may still link a bare
 * `http(s)://` or `www.` address in the prose; that is an address the user
 * wrote, never a relative in-app link. A loop, not a regular expression,
 * because a line may be 256 KiB long.
 */
function quotedLine(line: string): boolean {
  if (!line.startsWith("> ")) return false;
  for (let index = 2; index < line.length; index++) {
    const char = line[index]!;
    if (char === "\\") {
      if (!QUOTE_ESCAPED.has(line[index + 1] ?? "")) return false;
      index++;
    } else if (char === "&") {
      const entity = ["&amp;", "&lt;", "&gt;"].find(value => line.startsWith(value, index));
      if (entity === undefined) return false;
      index += entity.length - 1;
    } else if (QUOTE_ESCAPED.has(char) || char === "<" || char === ">") {
      return false;
    }
  }
  return true;
}

/** An ID as `knowledgeMarkdownId` spells it: its alphabet, decodable, and the one spelling of the decoded ID. */
function markdownIdValid(spelled: string): boolean {
  if (!/^[A-Za-z0-9._:%-]+$/.test(spelled)) return false;
  const id = decodeURIComponent(spelled);
  return id.length >= 1 && id.length <= 160 && knowledgeMarkdownId(id) === spelled;
}

/** The generated ID line of a current memory; the spelled ID has no `;`. */
const ID_LINE = /^ID: ([^;]+); revision: [1-9]\d{0,15}; truncated: (?:true|false)$/;

/** One line of text as the export's `quote` writes it, for text without a line break. */
const QUOTE_ENTITIES: Readonly<Record<string, string>> = Object.freeze({ "&": "&amp;", "<": "&lt;", ">": "&gt;" });
const quoteLine = (text: string) => `> ${[...text].map(char => (QUOTE_ESCAPED.has(char) ? `\\${char}` : QUOTE_ENTITIES[char] ?? char)).join("")}`;

/**
 * Whether `displayed`, the line the export writes just before a memory link,
 * shows the ID `spelled` (the `knowledgeMarkdownId` spelling of the linked ID).
 * A current memory's line is its `ID:` line. A superseded memory's line is
 * its generated status line, quoted: its fixed prefix with that ID is
 * compared, and its timestamp is never read. Only the position binds the
 * line to the link, so quoted prose elsewhere is never read as an ID.
 */
function displayedIdMatches(superseded: boolean, displayed: string, spelled: string): boolean {
  if (!superseded) return ID_LINE.exec(displayed)?.[1] === spelled;
  const head = quoteLine(`Status: superseded; ID: ${spelled}; revision: `);
  if (!displayed.startsWith(head)) return false;
  const rest = displayed.slice(head.length);
  return /^[1-9]\d{0,15}; superseded at: /.test(rest)
    && (rest.endsWith("; excerpt truncated: true") || rest.endsWith("; excerpt truncated: false"));
}

/**
 * A generated memory link line of the body, `[label](target)`, whose target
 * is exactly the `knowledgeMarkdownLinkTarget` spelling of a link to a memory
 * of `project`: the record decodes to an ID of at most 160 code units, and no
 * other spelling of that link is accepted. `displayed`, the preceding
 * non-empty line, must show that same ID, so a link cannot point at another
 * valid record (an ID with a literal `%28`, say) than the one listed. The
 * task link is part of the header.
 */
function linkLineValid(line: string, displayed: string, project: ProjectId): boolean {
  const label = /^\[(Open memory|Open superseded memory)\]\(/.exec(line);
  if (label === null || !line.endsWith(")")) return false;
  const target = line.slice(label[0].length, -1);
  // The link with an empty record ID is the prefix every memory link of the project starts with.
  const prefix = knowledgeMarkdownLinkTarget(knowledgeSourceHref(project, { kind: "memory", id: "", revision: 1 }));
  if (!target.startsWith(prefix)) return false;
  const id = decodeURIComponent(target.slice(prefix.length));
  if (id.length < 1 || id.length > 160 || target !== knowledgeMarkdownLinkTarget(knowledgeSourceHref(project, { kind: "memory", id, revision: 1 }))) return false;
  return displayedIdMatches(label[1] === "Open superseded memory", displayed, knowledgeMarkdownId(id));
}

/**
 * The fixed header of a Markdown export, then every line of its body: empty,
 * quoted user text, a generated memory link into `project`, or one of the
 * fixed generated lines. Record IDs on those lines use the shared spelling,
 * so an imported ID cannot add a line, markup or link, and each memory link
 * names the ID of the line before it. A raw `&knowledgeProject=` is checked
 * across the whole content as well.
 */
function checkMarkdown(content: string, result: { generatedAt: string; projectId: string; taskId: string; fingerprint: string; nextOffset: number | null }, project: ProjectId): void {
  const taskLink = knowledgeMarkdownLinkTarget(knowledgeSourceHref(project, { kind: "task", id: result.taskId, revision: 1 }));
  const head = `# Task context\n\nFormat: 1\n\nGenerated: ${result.generatedAt}\n\nProject: ${project}\n\n[Open task](${taskLink})\n\nPage: `;
  ensure(content.startsWith(head));
  let rest = content.slice(head.length);
  const pageLine = /^(?:0|[1-9]\d{0,6}); limit: [1-9]\d{0,2}\n\nTask: /.exec(rest);
  if (pageLine === null) throw fail();
  rest = rest.slice(pageLine[0].length);
  const taskId = knowledgeMarkdownId(result.taskId);
  ensure(rest.startsWith(`${taskId} (revision `));
  rest = rest.slice(taskId.length + " (revision ".length);
  const revisionLine = /^[1-9]\d{0,15}\)/.exec(rest);
  if (revisionLine === null) throw fail();
  rest = rest.slice(revisionLine[0].length);
  const scopeHead = `\n\nFingerprint: ${result.fingerprint}\n\nNext offset: ${result.nextOffset ?? "none"}\n\n## Scope\n\n`;
  ensure(rest.startsWith(scopeHead));
  const limits = `Limits: depth ${KNOWLEDGE_HISTORY_MAX_DEPTH}; predecessors ${KNOWLEDGE_HISTORY_MAX_ITEMS}; bytes ${KNOWLEDGE_HISTORY_MAX_BYTES} per page`;
  // The export separates lines with blank ones: the line a link follows is the last non-empty one.
  let previous = "";
  for (const line of rest.slice(scopeHead.length).split(/\r\n|\r|\n/)) {
    if (line === "") continue;
    const displayed = previous;
    previous = line;
    if (line === limits || quotedLine(line)) continue;
    if (/^## (?:Decisions|Proposals|Open questions|Evidence|Superseded history \(not current decisions or proposals\))$/.test(line)) continue;
    if (/^(?:Scope truncated|History truncated \(including omitted chains\)): (?:true|false)$/.test(line)) continue;
    const idLine = ID_LINE.exec(line);
    if (idLine !== null) { ensure(markdownIdValid(idLine[1]!)); continue; }
    ensure(linkLineValid(line, displayed, project));
  }
  const marker = "&knowledgeProject=";
  const own = `${marker}${knowledgeMarkdownLinkTarget(encodeURIComponent(project))}&`;
  for (let index = content.indexOf(marker); index !== -1; index = content.indexOf(marker, index + 1)) ensure(content.startsWith(own, index));
}

function projectExport(value: unknown, scope: Scope): void {
  const result = check<{ generatedAt: string; projectId: string; taskId: string; fingerprint: string; format: "json" | "markdown"; content: string; nextOffset: number | null }>(exportResult, value);
  ensure(scope.record !== null && result.projectId === scope.project && result.taskId === scope.record);
  ensure(bytes(result) <= KNOWLEDGE_CONTEXT_MAX_BYTES);
  if (result.format === "markdown") { checkMarkdown(result.content, result, scope.project); return; }
  // The JSON export is the context itself, indented by two spaces: parse it, require that exact spelling and project it.
  const parsed: unknown = JSON.parse(result.content);
  ensure(JSON.stringify(parsed, null, 2) === result.content);
  const context = checkTaskContext(serializeRelease(parsed), scope.project, result.taskId);
  ensure(context.generatedAt === result.generatedAt && context.fingerprint === result.fingerprint && context.nextOffset === result.nextOffset);
}

const PROJECTORS: Readonly<Record<MemoryOperation, (value: unknown, scope: Scope) => void>> = Object.freeze(Object.assign(Object.create(null) as Record<MemoryOperation, (value: unknown, scope: Scope) => void>, {
  memories: projectMemories,
  memory: projectMemory,
  create_memory: (value: unknown, scope: Scope) => projectWrite("create_memory", value, scope),
  update_memory: (value: unknown, scope: Scope) => projectWrite("update_memory", value, scope),
  approve_memory: (value: unknown, scope: Scope) => projectWrite("approve_memory", value, scope),
  archive_memory: (value: unknown, scope: Scope) => projectWrite("archive_memory", value, scope),
  restore_memory: (value: unknown, scope: Scope) => projectWrite("restore_memory", value, scope),
  supersede_memory: (value: unknown, scope: Scope) => projectWrite("supersede_memory", value, scope),
  search: projectSearch,
  task_context: projectContext,
  check_context_export: projectCheck,
  export_context: projectExport,
}));

/**
 * The released result of one of the twelve memory operations: a fresh plain
 * copy of `value`, checked as described above against `resources.project`
 * (`project`), `resources.record` (the memory, or the task of a context) and,
 * for a replacement, `resources.replacement`. Slots outside those the
 * operation names are refused. Throws `internal`/`invalid_projection` on any
 * fault, including a name outside the twelve.
 */
export function projectMemoryResult(name: KnowledgeContentName, value: unknown, resources: ResolvedResources): Record<string, unknown> {
  try {
    if (!isMemoryOperation(name)) throw fail();
    const scope = scopeOf(name, resources);
    const released = serializeRelease(value);
    if (typeof released !== "object" || released === null || Array.isArray(released)) throw fail();
    PROJECTORS[name](released, scope);
    const keys = PUBLIC_KEYS[name];
    for (const key of Object.keys(released)) ensure(keys.includes(key));
    return released as Record<string, unknown>;
  } catch {
    throw fail();
  }
}
