import { createHash } from "node:crypto";
import type { AuthenticatedPrincipal, IdentityService } from "@/server/modules/identity";
import type { KnowledgeInput } from "@/shared/contracts/knowledge";
import { knowledgeContentSchemas, type KnowledgeContentRequest } from "@/shared/contracts/knowledge-content";
import {
  taskCurrentStateSchema, TASK_STATE_MAX_BYTES, TASK_STATE_MAX_SOURCES,
  type KnowledgeContentTaskStateView, type KnowledgeTaskStateReplyThread, type KnowledgeTaskStateView, type TaskCurrentState, type TaskStateInput,
} from "@/shared/contracts/knowledge-task-state";
import { KNOWLEDGE_PROVENANCE_METHODS, operatorProvenanceConsistent } from "@/shared/contracts/operator-provenance";
import { nextRevision, type KnowledgeContentScope } from "./content-scope";
import type { KnowledgeMutationContext, KnowledgeMutationResult, KnowledgeOperationsMutationContext, KnowledgeStore, KnowledgeTask } from "./contracts";
import { KnowledgeError } from "./knowledge-error";
import { assessTaskState, taskStateSources } from "./task-state-assessment";

function canonical(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value !== null && typeof value === "object") return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

type TaskStateWriter = TaskCurrentState["writtenBy"];
interface TaskStateWriteInput { projectId: string; taskId: string; expectedRevision: number; status?: KnowledgeTask["status"]; state: TaskStateInput }

/**
 * The stored task state as every reader sees it: the authorized project's
 * task, its stored state (or `stateUnreadable`), cited reply parents and the
 * read-time assessment. Every lookup is scoped to `projectId`; a task of
 * another project is `not_found` exactly as a missing one. Authorization is
 * the caller's.
 */
export function readTaskStateView(store: KnowledgeStore, projectId: string, taskId: string): KnowledgeTaskStateView {
  const task = store.getTask(projectId, taskId);
  if (!task) throw new KnowledgeError("not_found", "Nie znaleziono zadania.");
  const raw = store.getTaskStateJson(projectId, taskId) ?? null;
  let state: TaskCurrentState | null = null;
  let stateUnreadable = false;
  if (raw !== null) {
    try {
      const parsed = taskCurrentStateSchema.safeParse(JSON.parse(raw));
      if (parsed.success) state = parsed.data; else stateUnreadable = true;
    } catch { stateUnreadable = true; }
  }
  // Resolve navigation against the authorized project, never a caller-supplied parent.
  const replyThreadIds = Object.fromEntries((state ? taskStateSources(state) : []).flatMap(source => {
    if (source.kind !== "reply") return [];
    const reply = store.getReply(projectId, source.id);
    return reply ? [[source.id, reply.threadId]] : [];
  }));
  const facts = state ? store.taskStateFacts(projectId, task, state) : null;
  // The default accepted set (OWNER_CONSENT_METHODS) is the only consent policy; no caller widens it.
  const assessment = assessTaskState(task, state, facts ?? { changes: { descriptionChanged: false, memoriesChanged: 0, attachmentsAdded: 0, repliesAdded: 0, staleSources: 0, inactiveSources: 0 }, presentAttachments: new Set(), decision: null });
  const { description: _description, ...summary } = task;
  void _description;
  return { task: summary, state, stateUnreadable, replyThreadIds, assessment, systemFacts: store.taskSystemFacts(projectId, taskId) };
}

/**
 * The operations-runner form of {@link readTaskStateView}: the same view,
 * with reply parents as `{ replyId, threadId }` entries instead of a map, so
 * no stored reply ID (an imported `__proto__` or `toJSON` included) becomes
 * an object key. The legacy read resolves the parents; this keeps each cited
 * reply it resolved once, in citation order. Every other field is the legacy
 * value as is.
 */
export function readContentTaskStateView(store: KnowledgeStore, projectId: string, taskId: string): KnowledgeContentTaskStateView {
  const view = readTaskStateView(store, projectId, taskId);
  // `Object.fromEntries` defines own data properties, `__proto__` included, so an own lookup finds every resolved parent.
  const parents = view.replyThreadIds;
  const seen = new Set<string>();
  const replyThreadIds: KnowledgeTaskStateReplyThread[] = [];
  for (const source of view.state ? taskStateSources(view.state) : []) {
    if (source.kind !== "reply" || seen.has(source.id)) continue;
    seen.add(source.id);
    if (Object.hasOwn(parents, source.id)) replyThreadIds.push({ replyId: source.id, threadId: parents[source.id] });
  }
  return { task: view.task, state: view.state, stateUnreadable: view.stateUnreadable, replyThreadIds, assessment: view.assessment, systemFacts: view.systemFacts };
}

/**
 * Every check of a task-state write before its store call, in the legacy
 * order: active project, the task in this project, its revision (and that a
 * next safe revision exists), the state's structure and project-scoped
 * references, then the complete stored state and its size. `now` is read
 * once, after validation, as the legacy clock was.
 * `writtenBy` is the server's attribution and overrides anything in `state`.
 */
export function prepareTaskStateWrite(store: KnowledgeStore, input: TaskStateWriteInput, now: () => string, writtenBy: TaskStateWriter): { task: KnowledgeTask; state: TaskCurrentState } {
  const { projectId, taskId, expectedRevision } = input;
  if (store.getKnowledgeProject(projectId)?.status !== "active") throw new KnowledgeError("invalid_request", "Projekt wiedzy jest zarchiwizowany.");
  const current = store.getTask(projectId, taskId);
  if (!current) throw new KnowledgeError("not_found", "Nie znaleziono zadania.");
  if (current.revision !== expectedRevision) throw new KnowledgeError("revision_conflict", "Rewizja zadania uległa zmianie.", current.revision);
  const revision = nextRevision(current.revision);
  validateTaskState(store, projectId, taskId, input.state);

  const at = now();
  const status = input.status ?? current.status;
  const task: KnowledgeTask = { ...current, status, revision, updatedAt: at };
  const state: TaskCurrentState = { ...input.state, formatVersion: 1, taskRevision: task.revision, statusAtWrite: status, writtenAt: at,
    writtenBy: { principalId: writtenBy.principalId, authenticationMethod: writtenBy.authenticationMethod } };
  if (Buffer.byteLength(JSON.stringify(state), "utf8") > TASK_STATE_MAX_BYTES) throw new KnowledgeError("limit_exceeded", "Task state exceeds 16 KiB; move narrative to a discussion reply or attachment.");
  return { task, state };
}

/** Structural checks only; contradictions between facts are accepted and reported on read. */
function validateTaskState(store: KnowledgeStore, projectId: string, taskId: string, state: TaskStateInput): void {
  const invalid = (message: string) => { throw new KnowledgeError("invalid_request", message); };
  const sources = taskStateSources(state);
  if (sources.length > TASK_STATE_MAX_SOURCES) invalid(`Task state cites more than ${TASK_STATE_MAX_SOURCES} unique sources.`);
  for (const source of sources) {
    if (source.kind === "external" || source.kind === "repository") continue;
    if (source.kind === "attachment") {
      if (!store.getAttachment(projectId, source.id)) throw new KnowledgeError("not_found", "Cited attachment not found in this project.");
      continue;
    }
    if (source.kind === "task" && source.id === taskId) invalid("A task state cannot cite its own task.");
    requireCurrent(store, projectId, source.kind, source.id, source.revision);
  }
  for (const stage of ["merge", "ci", "review", "evidence", "deploy"] as const) {
    const fact = state.delivery[stage];
    if (!("applies" in fact) || !fact.applies) continue;
    if (fact.openFindings !== undefined && stage !== "review") invalid("Only review records open findings.");
    if (fact.attachments !== undefined && stage !== "evidence") invalid("Only evidence lists attachments.");
    if (fact.resultCommit !== undefined && stage !== "merge") invalid("Only merge records a result commit.");
    if (stage === "review" && fact.state === "findings_closed" && (fact.openFindings ?? 0) > 0) invalid("Closed findings cannot have open findings.");
    for (const attachmentId of fact.attachments ?? []) {
      const attachment = store.getAttachment(projectId, attachmentId);
      if (!attachment || attachment.recordKind !== "task" || attachment.recordId !== taskId) invalid("Evidence attachments must belong to this task.");
    }
  }
  const decision = state.ownerDecision;
  const reference = decision.state === "recorded" ? decision.decisionRef : decision.state === "needed" ? decision.proposalRef : undefined;
  if (reference) {
    const memory = requireCurrent(store, projectId, "memory", reference.id, reference.revision);
    if (decision.state === "recorded" && (!("category" in memory) || memory.category !== "decision")) invalid("A recorded owner decision must reference a decision memory.");
  }
}

/** A cited record of this project at the cited revision; another project's record is `not_found` exactly as a missing one. */
function requireCurrent(store: KnowledgeStore, projectId: string, kind: "thread" | "reply" | "task" | "memory", id: string, revision: number) {
  const record = kind === "task" ? store.getTask(projectId, id) : kind === "thread" ? store.getThread(projectId, id)
    : kind === "reply" ? store.getReply(projectId, id) : store.getMemory(projectId, id);
  if (!record) throw new KnowledgeError("not_found", "Source not found in this project.");
  if (record.revision !== revision && !(kind === "task" && record.revision > revision && store.taskChangedOnlyByState(projectId, id, revision)))
    throw new KnowledgeError("revision_conflict", "Source revision changed.", record.revision);
  return record;
}

export type TaskStateContentRequest = Extract<KnowledgeContentRequest, { operation: "task_state" | "update_task_state" }>;

/** The runner's strict write input (no idempotency key: the runner owns replay); parsed again here, idempotently. */
const updateInputSchema = knowledgeContentSchemas.update_task_state;

/** The verified author as Knowledge provenance; anything else is a server fault, never a caller refusal. */
function trustedWriter(actor: KnowledgeContentScope["actor"]): KnowledgeOperationsMutationContext["actor"] {
  if (typeof actor !== "object" || actor === null) throw new TypeError("A task-state write requires the verified author.");
  const { principalId, authenticationMethod } = actor;
  if (typeof principalId !== "string" || !principalId || !(KNOWLEDGE_PROVENANCE_METHODS as readonly unknown[]).includes(authenticationMethod)
    || !operatorProvenanceConsistent(principalId, authenticationMethod)) {
    throw new TypeError("Invalid task-state author.");
  }
  return { principalId, authenticationMethod };
}

/**
 * The operations-runner form of `knowledge.task_state` (row 7.28) and
 * `knowledge.update_task_state` (row 7.29). The runner has authorized the
 * project and the record, and owns replay, retention and notifications; this
 * function applies the service invariants against the store.
 *
 * A read returns the legacy view with reply parents as a list
 * ({@link readContentTaskStateView}) and never commits. A write
 * requires `scope.actor`, checks everything `prepareTaskStateWrite` checks and
 * that the complete stored state is readable, passes the complete candidate
 * `{ value: { task, state } }` to `scope.commit`, then writes once under an
 * operations context (no `knowledge_idempotency`) and returns the stored
 * `{ value }`. The author is `scope.actor`, never input. A state write never
 * approves a memory, so it never confers owner consent: consent stays derived
 * from a decision memory's approval and `OWNER_CONSENT_METHODS`.
 */
export function runTaskStateContent(store: KnowledgeStore, request: TaskStateContentRequest, scope: KnowledgeContentScope): object {
  if (request.operation === "task_state") return readContentTaskStateView(store, request.input.projectId, request.input.taskId);
  if (request.operation !== "update_task_state") throw new TypeError("Unsupported task-state operation.");
  const actor = trustedWriter(scope.actor);
  const parsed = updateInputSchema.safeParse(request.input);
  if (!parsed.success) throw new KnowledgeError("invalid_request", "Invalid task state.");
  const input = parsed.data;
  const { task, state } = prepareTaskStateWrite(store, input, () => scope.now, actor);
  // The stored form must read back: a state the readers would call unreadable is never written.
  if (!taskCurrentStateSchema.safeParse(state).success) throw new TypeError("The prepared task state is not readable.");
  scope.commit({ value: { task, state } });
  const context: KnowledgeOperationsMutationContext = { via: "operations", actor, projectId: input.projectId };
  const result = store.updateTaskState(task, state, input.expectedRevision, context);
  return { value: result.value };
}

/** Current task state: explicit writes, deterministic read-time assessment, no generated text. */
export class KnowledgeTaskStateService {
  constructor(
    private readonly store: KnowledgeStore,
    private readonly identity: Pick<IdentityService, "authorizeKnowledge">,
    private readonly clock: () => string,
    private readonly changed: (projectId: string) => void,
  ) {}

  read(input: KnowledgeInput<"task_state">, actor: AuthenticatedPrincipal): KnowledgeTaskStateView {
    this.identity.authorizeKnowledge(actor, input.projectId, "knowledge:read");
    return readTaskStateView(this.store, input.projectId, input.taskId);
  }

  update(input: KnowledgeInput<"update_task_state">, actor: AuthenticatedPrincipal): KnowledgeMutationResult<{ task: KnowledgeTask; state: TaskCurrentState }> {
    const { projectId, taskId, expectedRevision } = input;
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:write", { allowArchived: true });
    // Responses contain retained record content, as with other mutations.
    this.identity.authorizeKnowledge(actor, projectId, "knowledge:read", { allowArchived: true });
    const context: KnowledgeMutationContext = { actor, projectId, idempotencyKey: input.idempotencyKey,
      requestHash: createHash("sha256").update(canonical({ operation: "task.update_state", projectId, taskId, expectedRevision, status: input.status ?? null, state: input.state })).digest("hex") };
    const replay = this.store.findIdempotentResult<{ task: KnowledgeTask; state: TaskCurrentState }>("task.update_state", context);
    if (replay) return replay;
    const { task, state } = prepareTaskStateWrite(this.store, input, this.clock, { principalId: actor.principalId, authenticationMethod: actor.authenticationMethod });
    const result = this.store.updateTaskState(task, state, expectedRevision, context);
    if (!result.replayed) this.changed(projectId);
    return result;
  }
}
