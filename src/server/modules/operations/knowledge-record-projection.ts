import { types } from "node:util";
import { z } from "zod";
import type { KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import { knowledgeSourceSchema } from "@/shared/contracts/knowledge-memory-schemas";
import { taskCurrentStateSchema, TASK_STATE_MAX_SOURCES } from "@/shared/contracts/knowledge-task-state";
import { projectId as contractProjectId } from "@/shared/contracts/operations";
import { KNOWLEDGE_PROVENANCE_METHODS, operatorProvenanceConsistent } from "@/shared/contracts/operator-provenance";
import { OperationError } from "./errors";
import { knowledgeRecordAddress, type KnowledgeRecordAddress, type KnowledgeRecordRefKind } from "./knowledge-record";
import { MAX_PAGE_SIZE, serializeRelease } from "./release";
import type { ResolvedResources } from "./requirements";

/**
 * Release projection of the Knowledge thread, reply, task, task-state,
 * relation and history operations (D3-2a; dispositions section 3.8, rows
 * 7.15 to 7.29 of section 5.7 without the mounted `create_thread`).
 *
 * The runner calls {@link projectRecordResult} on the candidate before the
 * commit point, on release and on replay. The result looks exactly like the
 * legacy DTO of `KnowledgeService.dispatch` (`modules/knowledge/content.ts`
 * and `task-state-service.ts`), except the reply parents of a task-state
 * view, which are a list (below); a write is `{ value }`, never `replayed`.
 *
 * The value is first copied by the strict release serializer, so no
 * accessor, proxy, `toJSON`, class instance or cycle reaches a check, and
 * every later read sees plain data. That copy is then checked against exact
 * field allowlists at every level (strict objects: an unknown field anywhere
 * is a fault), bounds and closed vocabularies, and against the resolved
 * resources:
 *
 * - every row carries the authorized project (`resources.project`); a page
 *   that mixes in another project's row is a fault, never filtered;
 * - a record operation's row is the resolved record (`resources.record`,
 *   decoded by `knowledgeRecordAddress`) of the kind the operation names; a
 *   reply page and a new reply belong to the resolved thread, a relation
 *   touches the resolved record and its destination is the other endpoint,
 *   a history entry is about the resolved record, and a task created from a
 *   thread is linked to that thread by one `derived_from` relation.
 *
 * Nothing is added, renamed, trimmed or reordered: the checked copy is
 * returned as is. Prose (titles, bodies, imported attributions) is bounded,
 * never rewritten. `historicalImport` of a reply, the thread `presentation`,
 * the stored task state (`taskCurrentStateSchema`) and memory history
 * comparisons are released as the store derived them.
 *
 * The task-state view carries reply parents as a list of strict
 * `{ replyId, threadId }` entries (`KnowledgeContentTaskStateView`), never as
 * a map: a stored reply ID such as `__proto__` or `toJSON` is a string value,
 * which the serializer releases, not a key it refuses. Each entry names a
 * reply the state cites, once, and at most {@link TASK_STATE_MAX_SOURCES}
 * appear.
 *
 * `previousJson` is the history row's original text: the stored
 * `previous_json` column, a string or `null`, never parsed, re-encoded or
 * replaced by an object. It has no length bound of its own: a legacy or
 * transferred snapshot can be longer than any guessed ceiling, and the page
 * size and the transport's response limit bound the whole result. A history
 * comparison appears only on memory history, as `listHistory` adds it.
 *
 * Any fault, whatever throws it, is `internal`/`invalid_projection`.
 */

/** The operations this module projects, in the matrix's row order. */
export const KNOWLEDGE_RECORD_PROJECTION_NAMES = Object.freeze([
  "threads", "reply", "thread", "replies", "tasks", "task", "relations", "history",
  "create_reply", "create_task", "task_from_thread", "update_task", "task_state", "update_task_state",
] as const satisfies readonly KnowledgeContentName[]);
export type KnowledgeRecordProjectionName = typeof KNOWLEDGE_RECORD_PROJECTION_NAMES[number];

/**
 * The longest imported attribution text (`sourceAuthor`, `sourceDate`) of a
 * reply, in UTF-16 code units. The store releases the `author` and `date` of
 * the imported payload verbatim (`mapReply` in `knowledge-queries.ts`), and
 * the import bounds only the payload, so a stored value can be far longer
 * than any real attribution. 256 Ki units is the ceiling of one field; the
 * transport's total byte limit still bounds the whole response.
 */
export const KNOWLEDGE_IMPORTED_TEXT_LENGTH = 256 * 1024;
/** The longest thread preview, in code points: `compactPreview` cuts at 180, astral characters included. */
export const KNOWLEDGE_PREVIEW_CODE_POINTS = 180;

const fault = () => new OperationError("internal", "invalid_projection");

// A lone surrogate: SQLite stores it as U+FFFD, so a stored ID never has one.
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;

// Field grammars -------------------------------------------------------------

/** A stored record or principal ID: the reference grammar of `knowledge-record.ts` (imports may store any of these). */
const recordId = z.string().min(1).max(160).refine(value => !ILL_FORMED.test(value));
/** The project is checked by equality with the resolved project, which already has the contract grammar. */
const projectField = z.string();
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
/** Stored timestamps are released verbatim: imported rows keep their own spelling. */
const time = z.string().min(1).max(64);
const title = z.string().min(1).max(200);
const longText = z.string().min(1).max(65_536);
const recordKind = z.enum(["thread", "reply", "task", "memory"]);
const taskStatus = z.enum(["open", "in_progress", "blocked", "done", "archived"]);
const taskPriority = z.enum(["now", "next", "later"]);
const memoryStatus = z.enum(["active", "archived", "superseded"]);
const pageItems = <T extends z.ZodType>(item: T) => z.array(item).max(MAX_PAGE_SIZE);
const nextOffset = count.nullable();

// Rows -----------------------------------------------------------------------

/** At most 180 code points, so at most twice as many UTF-16 units; counted only once the length bound holds. */
const preview = z.string().max(KNOWLEDGE_PREVIEW_CODE_POINTS * 2).refine(value => Array.from(value).length <= KNOWLEDGE_PREVIEW_CODE_POINTS);
const presentation = z.strictObject({ displayTitle: title, preview, imported: z.boolean(), replyCount: count });
const threadCore = { id: recordId, projectId: projectField, title, revision, createdBy: recordId, createdAt: time, updatedAt: time };
/** `threads` items: the legacy `recordSummary`, without the body. */
const threadSummary = z.strictObject({ ...threadCore, presentation: presentation.optional() });
const thread = z.strictObject({ ...threadCore, body: longText, presentation: presentation.optional() });

/** The store's derived attribution of an imported reply; its parts agree as `mapReply` builds them. */
const historicalImport = z.strictObject({
  sourceAttribution: z.enum(["verified", "unverified"]),
  sourceAuthor: z.string().min(1).max(KNOWLEDGE_IMPORTED_TEXT_LENGTH).nullable(),
  sourceDate: z.string().min(1).max(KNOWLEDGE_IMPORTED_TEXT_LENGTH).nullable(),
  sourceDateStatus: z.enum(["valid", "missing", "invalid", "unverified"]),
  sourceOrder: z.enum(["verified", "unverified"]),
}).refine(value => value.sourceAttribution === "unverified"
  ? value.sourceAuthor === null && value.sourceDate === null && value.sourceDateStatus === "unverified"
  : value.sourceDateStatus !== "unverified" && (value.sourceDate === null) === (value.sourceDateStatus === "missing"));
const replyCore = { id: recordId, projectId: projectField, threadId: recordId, body: longText, revision, createdBy: recordId, createdAt: time, updatedAt: time };
const reply = z.strictObject({ ...replyCore, historicalImport: historicalImport.optional() });
/** A reply just written is never imported. */
const newReply = z.strictObject(replyCore);

const taskCore = { id: recordId, projectId: projectField, title, status: taskStatus, priority: taskPriority, revision, createdBy: recordId, createdAt: time, updatedAt: time };
/** `tasks` items and the task of a task-state view: the task without its description. */
const taskSummary = z.strictObject(taskCore);
const task = z.strictObject({ ...taskCore, description: longText });

const relationCore = {
  id: recordId, projectId: projectField, type: z.enum(["derived_from", "blocks", "relates_to", "supersedes"]),
  sourceKind: recordKind, sourceId: recordId, targetKind: recordKind, targetId: recordId, revision, createdBy: recordId, createdAt: time,
};
const relation = z.strictObject(relationCore);
/** Navigation data resolved in the same project: a status for a task or memory, a parent thread for a reply. */
const destination = z.strictObject({
  kind: recordKind, id: recordId, title,
  status: z.enum(["open", "in_progress", "blocked", "done", "archived", "active", "superseded"]).optional(),
  threadId: recordId.optional(),
}).refine(value => (value.kind === "reply") === (value.threadId !== undefined)
  && (value.kind === "task" ? taskStatus.safeParse(value.status).success
    : value.kind === "memory" ? memoryStatus.safeParse(value.status).success : value.status === undefined));
const relationView = z.strictObject({ ...relationCore, destination: destination.nullable() });

/** A memory snapshot as `memoryHistorySnapshot` builds it, with the same bounds. */
const memorySnapshot = z.strictObject({
  title: z.string().max(200), body: z.string().max(65_536), category: z.enum(["decision", "question", "note"]), status: memoryStatus,
  tags: z.array(z.string().max(80)).max(20), legacyId: z.string().max(160).nullable(), sources: z.array(knowledgeSourceSchema).max(20),
  approval: z.strictObject({ revision, principalId: z.string().max(160), approvedAt: z.string().max(80) }).nullable(),
  supersededBy: z.strictObject({ id: z.string().max(160), revision }).nullable(),
});
const historyEntry = z.strictObject({
  id: revision,
  projectId: projectField,
  recordKind: z.enum(["thread", "reply", "task", "memory", "project", "relation"]),
  recordId,
  operation: z.enum(["created", "updated", "archived", "linked", "unlinked", "approved", "superseded"]),
  // Opaque original text: only its type is checked.
  previousJson: z.string().nullable(),
  principalId: recordId,
  authenticationMethod: z.enum(KNOWLEDGE_PROVENANCE_METHODS),
  revision,
  createdAt: time,
  comparison: z.strictObject({ before: memorySnapshot.nullable(), after: memorySnapshot }).nullable().optional(),
}).refine(value => operatorProvenanceConsistent(value.principalId, value.authenticationMethod)
  // A missing "before" is claimed only for the first revision of a created memory with no previous text.
  && !(value.comparison && value.comparison.before === null
    && !(value.operation === "created" && value.revision === 1 && value.previousJson === null)));

// Task-state view --------------------------------------------------------------

const shortCommit = z.string().regex(/^[a-f0-9]{7}$/);
/**
 * The message values `assessTaskState` (`modules/knowledge/task-state-assessment.ts`)
 * produces, each with the grammar of its source: a blocker's text from the
 * parsed state, the task status, seven-character commits, an evidence
 * attachment ID, a non-zero source count and the approval method. No other
 * key is released.
 */
const findingValues = z.strictObject({
  blocker: z.string().min(1).max(200).optional(),
  status: taskStatus.optional(),
  ci: shortCommit.optional(),
  merged: shortCommit.optional(),
  deployed: shortCommit.optional(),
  attachment: z.string().min(1).max(160).optional(),
  count: z.string().regex(/^[1-9][0-9]{0,15}$/).optional(),
  method: z.union([z.enum(KNOWLEDGE_PROVENANCE_METHODS), z.literal("unknown")]).optional(),
});
type FindingValueKey = keyof z.output<typeof findingValues>;
const findingCode = z.enum([
  "done_with_open_blocker", "blocked_without_blocker", "open_blocker_not_blocked",
  "deploy_without_merge", "ci_not_merged_head", "deploy_not_merged_head",
  "evidence_missing", "claim_without_source", "source_stale", "source_inactive",
  "consent_missing", "consent_method_not_accepted", "consent_approval_imported", "next_step_on_done",
]);
type FindingCode = z.output<typeof findingCode>;
/** The exact value keys of each finding code, as `assessTaskState` adds them. */
const FINDING_VALUE_KEYS: Readonly<Record<FindingCode, readonly FindingValueKey[]>> = Object.freeze(Object.assign(Object.create(null) as Record<FindingCode, readonly FindingValueKey[]>, {
  done_with_open_blocker: ["blocker"],
  blocked_without_blocker: [],
  open_blocker_not_blocked: ["blocker", "status"],
  deploy_without_merge: [],
  ci_not_merged_head: ["ci", "merged"],
  deploy_not_merged_head: ["deployed", "merged"],
  evidence_missing: ["attachment"],
  claim_without_source: [],
  source_stale: ["count"],
  source_inactive: ["count"],
  consent_missing: [],
  consent_method_not_accepted: ["method"],
  consent_approval_imported: [],
  next_step_on_done: [],
} satisfies Record<FindingCode, readonly FindingValueKey[]>));
const finding = z.strictObject({
  code: findingCode,
  severity: z.enum(["conflict", "attention"]),
  fields: z.array(z.string().min(1).max(64)).max(8),
  values: findingValues,
}).refine(value => {
  const expected = FINDING_VALUE_KEYS[value.code];
  const keys = Object.keys(value.values);
  return keys.length === expected.length && expected.every(key => keys.includes(key));
});
const assessment = z.strictObject({
  freshness: z.enum(["missing", "current", "changed_since"]),
  changes: z.strictObject({
    taskRevisions: count, statusChanged: z.boolean(), descriptionChanged: z.boolean(), memoriesChanged: count,
    attachmentsAdded: count, repliesAdded: count, staleSources: count, inactiveSources: count,
  }),
  changeCount: count,
  findings: z.array(finding).max(128),
  ownerConsent: z.enum(["not_needed", "needed", "unknown", "proposal_only", "approved", "approved_method_not_accepted", "approval_invalidated"]),
  approvalMethod: z.enum(KNOWLEDGE_PROVENANCE_METHODS).nullable(),
  evidence: z.strictObject({ listed: count, present: count, missing: z.array(recordId).max(50) }).nullable(),
});
/** A cited reply and its parent discussion; the list form keeps every stored ID a value. */
const replyThread = z.strictObject({ replyId: recordId, threadId: recordId });
const taskStateView = z.strictObject({
  task: taskSummary,
  state: taskCurrentStateSchema.nullable(),
  stateUnreadable: z.boolean(),
  replyThreadIds: z.array(replyThread).max(TASK_STATE_MAX_SOURCES),
  assessment,
  systemFacts: z.strictObject({ approvedDecisions: count, proposals: count, openQuestions: count, attachments: count }),
});

// Results ----------------------------------------------------------------------

const written = <T extends z.ZodType>(value: T) => z.strictObject({ value });
type Scope = { readonly project: string; readonly record: KnowledgeRecordAddress | null };
type Projection = { readonly record: readonly KnowledgeRecordRefKind[] | null; readonly schema: z.ZodType; readonly keys: readonly string[]; check(value: never, scope: Scope): void };
type Row = { projectId: string };

const ensure = (condition: boolean): void => { if (!condition) throw fault(); };
const inProject = (row: Row, scope: Scope) => ensure(row.projectId === scope.project);
/** The resolved record of a record operation; the kind was checked against the operation when the scope was built. */
const resolved = (scope: Scope): KnowledgeRecordAddress => { if (!scope.record) throw fault(); return scope.record; };
const isResolved = (row: { id: string } & Row, scope: Scope) => { inProject(row, scope); ensure(row.id === resolved(scope).id); };

/** Reply IDs cited by a state; the view resolves a parent thread for these only. */
function citedReplies(value: unknown, into: Set<string>): Set<string> {
  if (Array.isArray(value)) for (const item of value) citedReplies(item, into);
  else if (value !== null && typeof value === "object") {
    for (const [key, item] of Object.entries(value)) {
      if (key === "sources" && Array.isArray(item)) {
        for (const source of item as Array<{ kind?: unknown; id?: unknown }>) if (source.kind === "reply" && typeof source.id === "string") into.add(source.id);
      } else citedReplies(item, into);
    }
  }
  return into;
}

/** One operation's projection: its record kinds (`null`: project only), its strict result schema and its resource checks. */
function define<S extends z.ZodType & { readonly shape: object }>(record: readonly KnowledgeRecordRefKind[] | null, schema: S, check: (value: z.output<S>, scope: Scope) => void): Projection {
  return Object.freeze({
    record: record === null ? null : Object.freeze([...record]), schema, keys: Object.freeze(Object.keys(schema.shape)), check: check as Projection["check"],
  });
}

const THREAD = ["thread"] as const;
const TASK = ["task"] as const;

const PROJECTIONS: ReadonlyMap<string, Projection> = new Map<KnowledgeRecordProjectionName, Projection>([
  ["threads", define(null, z.strictObject({ items: pageItems(threadSummary), nextOffset }), (value, scope) => {
    for (const item of value.items) inProject(item, scope);
  })],
  ["reply", define(["reply"], reply, isResolved)],
  ["thread", define(THREAD, thread, isResolved)],
  ["replies", define(THREAD, z.strictObject({ items: pageItems(reply), nextOffset, offset: count, targetFound: z.boolean().optional() }), (value, scope) => {
    for (const item of value.items) { inProject(item, scope); ensure(item.threadId === resolved(scope).id); }
  })],
  ["tasks", define(null, z.strictObject({
    items: pageItems(taskSummary), nextOffset,
    counts: z.strictObject({ active: count, now: count, next: count, blocked: count, done: count, all: count }), total: count,
  }), (value, scope) => {
    for (const item of value.items) inProject(item, scope);
  })],
  ["task", define(TASK, task, isResolved)],
  ["relations", define(["thread", "reply", "task", "memory"], z.strictObject({ items: pageItems(relationView), nextOffset }), (value, scope) => {
    const record = resolved(scope);
    for (const item of value.items) {
      inProject(item, scope);
      const fromRecord = item.sourceKind === record.kind && item.sourceId === record.id;
      ensure(fromRecord || (item.targetKind === record.kind && item.targetId === record.id));
      // The destination is the other endpoint, chosen exactly as `content.ts` chooses it.
      const other = fromRecord ? { kind: item.targetKind, id: item.targetId } : { kind: item.sourceKind, id: item.sourceId };
      if (item.destination !== null) ensure(item.destination.kind === other.kind && item.destination.id === other.id);
    }
  })],
  ["history", define(["thread", "reply", "task", "memory", "project", "relation"], z.strictObject({ items: pageItems(historyEntry), nextOffset }), (value, scope) => {
    const record = resolved(scope);
    for (const item of value.items) {
      inProject(item, scope);
      ensure(item.recordKind === record.kind && item.recordId === record.id);
      ensure(item.comparison === undefined || record.kind === "memory");
    }
  })],
  ["create_reply", define(THREAD, written(newReply), ({ value }, scope) => {
    inProject(value, scope);
    ensure(value.threadId === resolved(scope).id && value.revision === 1);
  })],
  ["create_task", define(null, written(task), ({ value }, scope) => {
    inProject(value, scope);
    ensure(value.revision === 1);
  })],
  ["task_from_thread", define(THREAD, written(z.strictObject({ task, relation })), ({ value }, scope) => {
    const { task: created, relation: link } = value;
    inProject(created, scope);
    inProject(link, scope);
    ensure(created.revision === 1 && link.revision === 1 && link.id !== created.id && link.createdBy === created.createdBy);
    ensure(link.type === "derived_from" && link.sourceKind === "task" && link.sourceId === created.id
      && link.targetKind === "thread" && link.targetId === resolved(scope).id);
  })],
  ["update_task", define(TASK, written(task), ({ value }, scope) => {
    isResolved(value, scope);
    ensure(value.revision >= 2);
  })],
  ["task_state", define(TASK, taskStateView, (value, scope) => {
    isResolved(value.task, scope);
    ensure(!(value.state !== null && value.stateUnreadable));
    // Each entry is a reply the state cites, named once.
    const cited = value.state === null ? new Set<string>() : citedReplies(value.state, new Set());
    const replies = value.replyThreadIds.map(entry => entry.replyId);
    ensure(new Set(replies).size === replies.length && replies.every(id => cited.has(id)));
  })],
  ["update_task_state", define(TASK, written(z.strictObject({ task, state: taskCurrentStateSchema })), ({ value }, scope) => {
    const { task: updated, state } = value;
    isResolved(updated, scope);
    ensure(updated.revision >= 2 && state.taskRevision === updated.revision && state.statusAtWrite === updated.status && state.writtenAt === updated.updatedAt);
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

/**
 * A plain copy of one resolved slot, or `undefined` when the slot is absent.
 * The copy refuses an accessor, a proxy, `toJSON` and a class instance at
 * any level, so the checks below read plain data only.
 */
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
 * `knowledge_record` reference in that project, of a kind the operation
 * names). A project-only operation has no `record` slot, and no other slot
 * (symbol keys included) is accepted; the resources object is never a proxy.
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
  ensure(record.kind !== "project" || record.id === project);
  return Object.freeze({ project: project as string, record });
}

/**
 * The top-level keys a result of the operation may carry, for the runner's
 * release allowlist. Throws `internal`/`invalid_projection` for an operation
 * this module does not project (memory, search and context operations, the
 * mounted `create_thread`, or an unknown name).
 */
export function recordPublicKeys(name: KnowledgeContentName): readonly string[] {
  return projection(name).keys;
}

/**
 * The released result of one operation: a fresh plain copy of `value`,
 * checked field by field and against the resolved resources, otherwise
 * unchanged. Throws `internal`/`invalid_projection` for any fault.
 */
export function projectRecordResult(name: KnowledgeContentName, value: unknown, resources: ResolvedResources): Record<string, unknown> {
  try {
    const entry = projection(name);
    const scope = scopeOf(entry, resources);
    const copy = serializeRelease(value);
    if (copy === null || typeof copy !== "object" || Array.isArray(copy)) throw fault();
    // Only checked: a schema's output (trimmed text in nested contracts, for example) is never released.
    const parsed = entry.schema.safeParse(copy);
    if (!parsed.success) throw fault();
    entry.check(copy as never, scope);
    return copy as Record<string, unknown>;
  } catch {
    throw fault();
  }
}
