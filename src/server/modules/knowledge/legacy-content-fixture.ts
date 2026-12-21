import type { KnowledgeFilters, KnowledgeRelationView, KnowledgeTaskPage } from "@/shared/contracts/knowledge";

import type { AuthenticatedPrincipal } from "@/server/modules/identity";
import type {
  KnowledgeHistoryEntry,
  KnowledgeHistoryOptions,
  KnowledgeMutationResult,
  KnowledgePage,
  KnowledgePageOptions,
  KnowledgeRecordKind,
  KnowledgeRelation,
  KnowledgeReply,
  KnowledgeTask,
  KnowledgeTaskPriority,
  KnowledgeTaskStatus,
  KnowledgeThread,
} from "./contracts";
import { KnowledgeError } from "./knowledge-error";
import { KnowledgeService, type KnowledgeWriteOptions } from "./knowledge-service";

/**
 * Test-only: the direct content methods `KnowledgeService` carried before
 * D3-2b, for suites that seed or inspect historical records the way the
 * released builds wrote them. Writes keep the legacy semantics: the caller's
 * `knowledge:write` (`allowArchived`), a `knowledge_idempotency` record under
 * the legacy operation names (`task.create`, `thread.create`, `reply.create`,
 * `task.create_from_thread`, `task.update`) and the same request hash as the
 * production `context`, the actor's principal as author, and one change
 * notification unless replayed. Reads check `knowledge:read` and return the
 * store's pages and records unchanged.
 *
 * It extends the production service, so `execute` and the project lifecycle
 * stay the real ones; it adds no legacy dispatch case. No production code
 * imports it: compositions, live transports and transport refusal tests use
 * `KnowledgeService` itself.
 */
export class LegacyKnowledgeContentService extends KnowledgeService {
  createTask(projectId: string, input: { title: string; description: string; priority?: KnowledgeTaskPriority }, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<KnowledgeTask> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:write", { allowArchived: true });
    const title = text(input.title, "Tytuł", 200);
    const description = text(input.description, "Opis", 65536);
    const priority = input.priority ?? "later";
    if (!["now", "next", "later"].includes(priority)) throw new KnowledgeError("invalid_request", "Nieprawidłowy priorytet.");
    const context = this.context("task.create", projectId, { title, description, priority }, options, actor);
    const replay = this.store.findIdempotentResult<KnowledgeTask>("task.create", context);
    if (replay) return replay;
    this.requireActiveProject(projectId);
    const now = this.clock();
    return this.notify(projectId, this.store.createTask({ id: this.id(), projectId, title, description, priority, status: "open", revision: 1, createdBy: actor.principalId, createdAt: now, updatedAt: now }, context));
  }

  listThreads(projectId: string, actor: AuthenticatedPrincipal, options: KnowledgePageOptions & KnowledgeFilters = {}): KnowledgePage<KnowledgeThread> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:read");
    const { limit, offset } = page(options);
    return this.store.listThreads(projectId, limit, offset, options);
  }

  thread(projectId: string, threadId: string, actor: AuthenticatedPrincipal): KnowledgeThread {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:read");
    const thread = this.store.getThread(projectId, threadId);
    if (!thread) throw new KnowledgeError("not_found", "Nie znaleziono wątku.");
    return thread;
  }

  listReplies(projectId: string, threadId: string, actor: AuthenticatedPrincipal, options: KnowledgePageOptions & { targetReplyId?: string } = {}) {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:read");
    if (!this.store.getThread(projectId, threadId)) throw new KnowledgeError("not_found", "Nie znaleziono wątku.");
    const { limit, offset } = page(options);
    return this.store.listReplies(projectId, threadId, limit, offset, options.targetReplyId);
  }

  listTasks(projectId: string, actor: AuthenticatedPrincipal, options: KnowledgePageOptions & KnowledgeFilters = {}): KnowledgeTaskPage<KnowledgeTask> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:read");
    const { limit, offset } = page(options);
    return this.store.listTasks(projectId, limit, offset, options);
  }

  task(projectId: string, taskId: string, actor: AuthenticatedPrincipal): KnowledgeTask {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:read");
    const task = this.store.getTask(projectId, taskId);
    if (!task) throw new KnowledgeError("not_found", "Nie znaleziono zadania.");
    return task;
  }

  relations(projectId: string, recordKind: KnowledgeRecordKind, recordId: string, actor: AuthenticatedPrincipal, options: KnowledgePageOptions = {}): KnowledgePage<KnowledgeRelationView> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:read");
    const { limit, offset } = page(options);
    const relations = this.store.listRelations(projectId, recordKind, recordId, limit, offset);
    const endpoints = relations.items.map(relation => relation.sourceKind === recordKind && relation.sourceId === recordId
      ? { kind: relation.targetKind, id: relation.targetId } : { kind: relation.sourceKind, id: relation.sourceId });
    const destinations = this.store.relationDestinations(projectId, endpoints);
    return { ...relations, items: relations.items.map((relation, index) => ({ ...relation, destination: destinations[index] ?? null })) };
  }

  history(projectId: string, recordKind: KnowledgeHistoryEntry["recordKind"], recordId: string, actor: AuthenticatedPrincipal, options: KnowledgeHistoryOptions = {}): KnowledgePage<KnowledgeHistoryEntry> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:read");
    const { limit, offset } = page(options);
    return this.store.listHistory(projectId, recordKind, recordId, limit, offset, options.includeComparison === true);
  }

  createThread(projectId: string, input: { title: string; body: string }, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<KnowledgeThread> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:write", { allowArchived: true });
    const title = text(input.title, "Tytuł", 200);
    const body = text(input.body, "Treść", 65_536);
    const context = this.context("thread.create", projectId, { title, body }, options, actor);
    const replay = this.store.findIdempotentResult<KnowledgeThread>("thread.create", context);
    if (replay) return replay;
    this.requireActiveProject(projectId);
    const now = this.clock();
    const thread: KnowledgeThread = { id: this.id(), projectId, title, body, revision: 1, createdBy: actor.principalId, createdAt: now, updatedAt: now };
    return this.notify(projectId, this.store.createThread(thread, context));
  }

  createReply(projectId: string, threadId: string, input: { body: string }, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<KnowledgeReply> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:write", { allowArchived: true });
    const body = text(input.body, "Treść", 65_536);
    const context = this.context("reply.create", projectId, { threadId, body }, options, actor);
    const replay = this.store.findIdempotentResult<KnowledgeReply>("reply.create", context);
    if (replay) return replay;
    this.requireActiveProject(projectId);
    if (!this.store.getThread(projectId, threadId)) throw new KnowledgeError("not_found", "Nie znaleziono wątku.");
    const now = this.clock();
    const reply: KnowledgeReply = { id: this.id(), projectId, threadId, body, revision: 1, createdBy: actor.principalId, createdAt: now, updatedAt: now };
    return this.notify(projectId, this.store.createReply(reply, context));
  }

  createTaskFromThread(projectId: string, threadId: string, input: { title: string; description: string; priority?: KnowledgeTaskPriority }, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<{ task: KnowledgeTask; relation: KnowledgeRelation }> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:write", { allowArchived: true });
    const title = text(input.title, "Tytuł", 200);
    const description = text(input.description, "Opis", 65_536);
    const priority = input.priority ?? "later";
    if (!["now", "next", "later"].includes(priority)) throw new KnowledgeError("invalid_request", "Nieprawidłowy priorytet.");
    const context = this.context("task.create_from_thread", projectId, { threadId, title, description, priority }, options, actor);
    const replay = this.store.findIdempotentResult<{ task: KnowledgeTask; relation: KnowledgeRelation }>("task.create_from_thread", context);
    if (replay) return replay;
    this.requireActiveProject(projectId);
    if (!this.store.getThread(projectId, threadId)) throw new KnowledgeError("not_found", "Nie znaleziono wątku.");
    const now = this.clock();
    const task: KnowledgeTask = { id: this.id(), projectId, title, description, priority, status: "open", revision: 1, createdBy: actor.principalId, createdAt: now, updatedAt: now };
    const relation: KnowledgeRelation = { id: this.id(), projectId, type: "derived_from", sourceKind: "task", sourceId: task.id, targetKind: "thread", targetId: threadId, revision: 1, createdBy: actor.principalId, createdAt: now };
    return this.notify(projectId, this.store.createTaskFromThread(task, relation, context));
  }

  updateTask(projectId: string, taskId: string, input: { title: string; description: string; status: KnowledgeTaskStatus; priority: KnowledgeTaskPriority; expectedRevision: number }, options: KnowledgeWriteOptions, actor: AuthenticatedPrincipal): KnowledgeMutationResult<KnowledgeTask> {
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:write", { allowArchived: true });
    if (!Number.isInteger(input.expectedRevision) || input.expectedRevision < 1) throw new KnowledgeError("invalid_request", "Oczekiwana rewizja musi być dodatnia.");
    const title = text(input.title, "Tytuł", 200);
    const description = text(input.description, "Opis", 65_536);
    if (!["open", "in_progress", "blocked", "done", "archived"].includes(input.status)) throw new KnowledgeError("invalid_request", "Nieprawidłowy stan.");
    if (!["now", "next", "later"].includes(input.priority)) throw new KnowledgeError("invalid_request", "Nieprawidłowy priorytet.");
    const payload = { taskId, title, description, status: input.status, priority: input.priority, expectedRevision: input.expectedRevision };
    const context = this.context("task.update", projectId, payload, options, actor);
    const replay = this.store.findIdempotentResult<KnowledgeTask>("task.update", context);
    if (replay) return replay;
    this.requireActiveProject(projectId);
    const current = this.store.getTask(projectId, taskId);
    if (!current) throw new KnowledgeError("not_found", "Nie znaleziono zadania.");
    const task = { ...current, title, description, status: input.status, priority: input.priority, revision: input.expectedRevision + 1, updatedAt: this.clock() };
    return this.notify(projectId, this.store.updateTask(task, input.expectedRevision, context));
  }
}

function text(value: string, label: string, maximum: number): string {
  const normalized = value.trim();
  if (!normalized || Buffer.byteLength(normalized, "utf8") > maximum) throw new KnowledgeError("invalid_request", `${label} ma nieprawidłową długość.`);
  return normalized;
}

function page(options: KnowledgePageOptions): { limit: number; offset: number } {
  const limit = options.limit ?? 25;
  const offset = options.offset ?? 0;
  if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new KnowledgeError("invalid_request", "Limit musi wynosić od 1 do 100.");
  if (!Number.isInteger(offset) || offset < 0) throw new KnowledgeError("invalid_request", "Offset musi być nieujemny.");
  return { limit, offset };
}
