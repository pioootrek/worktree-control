import type { KnowledgeContentRequest } from "@/shared/contracts/knowledge-content";
import type { KnowledgeRelationView, KnowledgeReplyPage, KnowledgeTaskPage } from "@/shared/contracts/knowledge";

import type {
  KnowledgeHistoryEntry,
  KnowledgeMutationResult,
  KnowledgeOperationsMutationContext,
  KnowledgePage,
  KnowledgeRelation,
  KnowledgeReply,
  KnowledgeStore,
  KnowledgeTask,
  KnowledgeTaskPriority,
  KnowledgeTaskStatus,
  KnowledgeThread,
} from "./contracts";
import { nextRevision, type KnowledgeContentScope } from "./content-scope";
import { KnowledgeError } from "./knowledge-error";
import { runMemoryContent } from "./knowledge-memory-service";
import { runTaskStateContent } from "./task-state-service";

/**
 * Knowledge content operations for the shared operations runner (D3-2):
 * rows 7.1–7.12 and 7.15–7.29 of the dispositions, without the already
 * mounted `create_thread`.
 *
 * Memory and task-state operations are delegated to their own modules. This
 * module serves threads, replies, tasks, relations and history with the same
 * top-level DTOs as `KnowledgeService.dispatch` and the same service
 * invariants, but no authorization, impersonation, legacy idempotency or
 * change notification: the runner authorized the project, resolved the
 * records, verified the author and owns retention and notifications.
 *
 * A write validates its input, the active project, every foreign reference
 * and the expected revision, builds the complete candidate, passes it to
 * `scope.commit`, and then makes one store call with an operations context.
 * It returns `{ value }` from the store, never `replayed`.
 */

type Operation = KnowledgeContentRequest["operation"];
type Request<K extends Operation> = Extract<KnowledgeContentRequest, { operation: K }>;
type Input<K extends Operation> = Request<K>["input"];

const PRIORITIES: readonly string[] = ["now", "next", "later"];
const STATUSES: readonly string[] = ["open", "in_progress", "blocked", "done", "archived"];
/** The record ID grammar of `@/shared/contracts/operations`, as the mounted `create_thread`. */
const RECORD_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** A lone surrogate: text that does not survive UTF-8 storage unchanged. */
const ILL_FORMED = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/;
const TITLE_BYTES = 200;
const TEXT_BYTES = 65_536;
/**
 * The JSON string form of a long text, as the mounted `create_thread`: escaped
 * text can be six times its UTF-8 size, and this keeps one candidate below the
 * retained result bound (256 KiB).
 */
const TEXT_JSON_BYTES = 192 * 1024;

export function runKnowledgeContent(store: KnowledgeStore, request: KnowledgeContentRequest, scope: KnowledgeContentScope): object {
  switch (request.operation) {
    case "memories": case "memory": case "create_memory": case "update_memory":
    case "approve_memory": case "archive_memory": case "restore_memory": case "supersede_memory":
    case "search": case "task_context": case "check_context_export": case "export_context":
      return runMemoryContent(store, request, scope);
    case "task_state": case "update_task_state":
      return runTaskStateContent(store, request, scope);
    case "threads": return threads(store, request.input);
    case "reply": return reply(store, request.input);
    case "thread": return thread(store, request.input);
    case "replies": return replies(store, request.input);
    case "tasks": return tasks(store, request.input);
    case "task": return task(store, request.input);
    case "relations": return relations(store, request.input);
    case "history": return history(store, request.input);
    case "create_reply": return createReply(store, request.input, scope);
    case "create_task": return createTask(store, request.input, scope);
    case "task_from_thread": return createTaskFromThread(store, request.input, scope);
    case "update_task": return updateTask(store, request.input, scope);
    default: {
      const unhandled: never = request;
      void unhandled;
      throw new KnowledgeError("invalid_request", "Invalid knowledge operation.");
    }
  }
}

// Reads ----------------------------------------------------------------------

function threads(store: KnowledgeStore, input: Input<"threads">) {
  const { limit, offset } = page(input);
  const result = store.listThreads(input.projectId, limit, offset, input);
  return { ...result, items: result.items.map(recordSummary) };
}

function reply(store: KnowledgeStore, input: Input<"reply">): KnowledgeReply {
  const found = store.getReply(input.projectId, input.replyId);
  if (!found) throw new KnowledgeError("not_found", "Reply not found.");
  return found;
}

function thread(store: KnowledgeStore, input: Input<"thread">): KnowledgeThread {
  const found = store.getThread(input.projectId, input.threadId);
  if (!found) throw threadNotFound();
  return found;
}

function replies(store: KnowledgeStore, input: Input<"replies">): KnowledgeReplyPage {
  if (!store.getThread(input.projectId, input.threadId)) throw threadNotFound();
  const { limit, offset } = page(input);
  return store.listReplies(input.projectId, input.threadId, limit, offset, input.targetReplyId);
}

function tasks(store: KnowledgeStore, input: Input<"tasks">) {
  const { limit, offset } = page(input);
  const result: KnowledgeTaskPage<KnowledgeTask> = store.listTasks(input.projectId, limit, offset, input);
  return { ...result, items: result.items.map(item => ({ ...recordSummary(item), status: item.status, priority: item.priority })) };
}

function task(store: KnowledgeStore, input: Input<"task">): KnowledgeTask {
  const found = store.getTask(input.projectId, input.taskId);
  if (!found) throw taskNotFound();
  return found;
}

function relations(store: KnowledgeStore, input: Input<"relations">): KnowledgePage<KnowledgeRelationView> {
  const { limit, offset } = page(input);
  const { projectId, recordKind, recordId } = input;
  const result = store.listRelations(projectId, recordKind, recordId, limit, offset);
  const endpoints = result.items.map(relation => relation.sourceKind === recordKind && relation.sourceId === recordId
    ? { kind: relation.targetKind, id: relation.targetId } : { kind: relation.sourceKind, id: relation.sourceId });
  const destinations = store.relationDestinations(projectId, endpoints);
  return { ...result, items: result.items.map((relation, index) => ({ ...relation, destination: destinations[index] ?? null })) };
}

function history(store: KnowledgeStore, input: Input<"history">): KnowledgePage<KnowledgeHistoryEntry> {
  const { limit, offset } = page(input);
  return store.listHistory(input.projectId, input.recordKind, input.recordId, limit, offset, input.includeComparison === true);
}

// Writes ---------------------------------------------------------------------

function createReply(store: KnowledgeStore, input: Input<"create_reply">, scope: KnowledgeContentScope): { value: KnowledgeReply } {
  const actor = author(scope);
  const body = longText(input.body, "Treść");
  requireActiveProject(store, input.projectId);
  if (!store.getThread(input.projectId, input.threadId)) throw threadNotFound();
  const now = timestamp(scope);
  const created: KnowledgeReply = { id: newId(scope), projectId: input.projectId, threadId: input.threadId, body, revision: 1,
    createdBy: actor.principalId, createdAt: now, updatedAt: now };
  scope.commit({ value: created });
  return written(store.createReply(created, context(input.projectId, actor)));
}

function createTask(store: KnowledgeStore, input: Input<"create_task">, scope: KnowledgeContentScope): { value: KnowledgeTask } {
  const actor = author(scope);
  const title = text(input.title, "Tytuł", TITLE_BYTES);
  const description = longText(input.description, "Opis");
  const priority = taskPriority(input.priority ?? "later");
  requireActiveProject(store, input.projectId);
  const now = timestamp(scope);
  const created: KnowledgeTask = { id: newId(scope), projectId: input.projectId, title, description, status: "open", priority, revision: 1,
    createdBy: actor.principalId, createdAt: now, updatedAt: now };
  scope.commit({ value: created });
  return written(store.createTask(created, context(input.projectId, actor)));
}

function createTaskFromThread(store: KnowledgeStore, input: Input<"task_from_thread">, scope: KnowledgeContentScope): { value: { task: KnowledgeTask; relation: KnowledgeRelation } } {
  const actor = author(scope);
  const title = text(input.title, "Tytuł", TITLE_BYTES);
  const description = longText(input.description, "Opis");
  const priority = taskPriority(input.priority ?? "later");
  requireActiveProject(store, input.projectId);
  if (!store.getThread(input.projectId, input.threadId)) throw threadNotFound();
  const now = timestamp(scope);
  const taskId = newId(scope);
  const relationId = newId(scope);
  if (relationId === taskId) throw new TypeError("Generated Knowledge record IDs collide.");
  const created: KnowledgeTask = { id: taskId, projectId: input.projectId, title, description, status: "open", priority, revision: 1,
    createdBy: actor.principalId, createdAt: now, updatedAt: now };
  const relation: KnowledgeRelation = { id: relationId, projectId: input.projectId, type: "derived_from", sourceKind: "task", sourceId: taskId,
    targetKind: "thread", targetId: input.threadId, revision: 1, createdBy: actor.principalId, createdAt: now };
  scope.commit({ value: { task: created, relation } });
  return written(store.createTaskFromThread(created, relation, context(input.projectId, actor)));
}

function updateTask(store: KnowledgeStore, input: Input<"update_task">, scope: KnowledgeContentScope): { value: KnowledgeTask } {
  const actor = author(scope);
  const expectedRevision = revision(input.expectedRevision);
  const title = text(input.title, "Tytuł", TITLE_BYTES);
  const description = longText(input.description, "Opis");
  const status = taskStatus(input.status);
  const priority = taskPriority(input.priority);
  requireActiveProject(store, input.projectId);
  const current = store.getTask(input.projectId, input.taskId);
  if (!current) throw taskNotFound();
  if (current.revision !== expectedRevision) throw new KnowledgeError("revision_conflict", "Rewizja zadania uległa zmianie.", current.revision);
  const updated: KnowledgeTask = { id: current.id, projectId: current.projectId, title, description, status, priority, revision: nextRevision(current.revision),
    createdBy: current.createdBy, createdAt: current.createdAt, updatedAt: timestamp(scope) };
  scope.commit({ value: updated });
  return written(store.updateTask(updated, expectedRevision, context(input.projectId, actor)));
}

// Invariants -----------------------------------------------------------------

function recordSummary(record: KnowledgeTask | KnowledgeThread) {
  const { id, projectId, title, revision, createdBy, createdAt, updatedAt } = record;
  return { id, projectId, title, revision, createdBy, createdAt, updatedAt,
    ...("presentation" in record && record.presentation ? { presentation: record.presentation } : {}) };
}

/** The scope's verified author, copied; a write without one is a wiring fault, never a client error. */
function author(scope: KnowledgeContentScope): KnowledgeOperationsMutationContext["actor"] {
  const actor = scope.actor;
  if (!actor || typeof actor.principalId !== "string" || !actor.principalId || typeof actor.authenticationMethod !== "string") {
    throw new TypeError("A Knowledge write requires a verified author.");
  }
  return { principalId: actor.principalId, authenticationMethod: actor.authenticationMethod };
}

function context(projectId: string, actor: KnowledgeOperationsMutationContext["actor"]): KnowledgeOperationsMutationContext {
  return { via: "operations", projectId, actor };
}

/** The phase clock, normalized as the mounted `create_thread`; an unusable time throws before the commit point. */
function timestamp(scope: KnowledgeContentScope): string {
  return new Date(scope.now).toISOString();
}

function newId(scope: KnowledgeContentScope): string {
  const id: unknown = scope.id();
  if (typeof id !== "string" || !RECORD_ID.test(id)) throw new TypeError("Invalid generated Knowledge record ID.");
  return id;
}

/** The store's answer without `replayed`; an operations context is never a replay. */
function written<T>(result: KnowledgeMutationResult<T>): { value: T } {
  if (result.replayed !== false) throw new TypeError("Unexpected Knowledge replay on the operations path.");
  return { value: result.value };
}

function requireActiveProject(store: KnowledgeStore, projectId: string): void {
  if (store.getKnowledgeProject(projectId)?.status !== "active") throw new KnowledgeError("invalid_request", "Projekt wiedzy jest zarchiwizowany.");
}

/** Trimmed text of 1 to `maximum` UTF-8 bytes that survives storage unchanged. */
function text(value: string, label: string, maximum: number): string {
  const normalized = typeof value === "string" ? value.trim() : "";
  if (!normalized || Buffer.byteLength(normalized, "utf8") > maximum) throw new KnowledgeError("invalid_request", `${label} ma nieprawidłową długość.`);
  if (ILL_FORMED.test(normalized)) throw new KnowledgeError("invalid_request", `${label} zawiera nieprawidłowe znaki.`);
  return normalized;
}

function longText(value: string, label: string): string {
  const normalized = text(value, label, TEXT_BYTES);
  if (Buffer.byteLength(JSON.stringify(normalized), "utf8") > TEXT_JSON_BYTES) throw new KnowledgeError("invalid_request", `${label} ma nieprawidłową długość.`);
  return normalized;
}

function taskPriority(value: string): KnowledgeTaskPriority {
  if (!PRIORITIES.includes(value)) throw new KnowledgeError("invalid_request", "Nieprawidłowy priorytet.");
  return value as KnowledgeTaskPriority;
}

function taskStatus(value: string): KnowledgeTaskStatus {
  if (!STATUSES.includes(value)) throw new KnowledgeError("invalid_request", "Nieprawidłowy stan.");
  return value as KnowledgeTaskStatus;
}

function revision(value: number): number {
  if (!Number.isInteger(value) || value < 1) throw new KnowledgeError("invalid_request", "Oczekiwana rewizja musi być dodatnia.");
  return value;
}

function page(options: { limit?: number; offset?: number }): { limit: number; offset: number } {
  const limit = options.limit ?? 25;
  const offset = options.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new KnowledgeError("invalid_request", "Limit musi wynosić od 1 do 100.");
  if (!Number.isInteger(offset) || offset < 0) throw new KnowledgeError("invalid_request", "Offset musi być nieujemny.");
  return { limit, offset };
}

const threadNotFound = () => new KnowledgeError("not_found", "Nie znaleziono wątku.");
const taskNotFound = () => new KnowledgeError("not_found", "Nie znaleziono zadania.");
