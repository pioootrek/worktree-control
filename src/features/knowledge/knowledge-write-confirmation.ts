import { z } from "zod";
import type { KnowledgeContentName } from "@/shared/contracts/knowledge-content";
import { taskCurrentStateSchema } from "@/shared/contracts/knowledge-task-state";

/**
 * Whether a 200 answer of a Knowledge content write confirms the request
 * that was sent (D3-2b). The operations client calls it on the `value` of
 * `{ value }` before it delivers the answer to a view: an editor that receives
 * a confirmation discards its draft and idempotency key, so an empty value, a
 * record of another project or another record must never look like one.
 *
 * Each write's value is checked against the request (`input`, as it was
 * sent, and the project it named):
 *
 * - its shape: the fields of the shared DTO (`KnowledgeMemory`,
 *   `KnowledgeReply`, `KnowledgeTask`, `KnowledgeRelation`, and
 *   `taskCurrentStateSchema` for a written task state), each of its type and
 *   closed vocabulary. A field the DTO does not name is ignored here; the
 *   controller's release projection is the strict check, and no prose is
 *   compared with the draft;
 * - its identity and project: every row carries the requested project, an
 *   update names the record it changed, a reply its thread, a derived task
 *   its `derived_from` relation to the thread, a supersession the replacement
 *   at the requested revision;
 * - its revision and state: a new record is at revision 1; a change is at the
 *   expected revision plus one (`nextRevision` on the controller), with the
 *   status the operation leaves (an approval of exactly that revision, an
 *   archive, a restore, a supersession) and, for a task, the status and
 *   priority the request set; a written task state records the task's new
 *   revision, status and write time.
 *
 * The verdict is `null` for a confirmation, `malformed_response` for a value
 * without the expected shape, and `mismatched_response` for a well-formed
 * value about another project, record, revision or state. An operation
 * outside the eleven content writes is never confirmed. Browser-safe: it
 * imports only shared contracts and never throws.
 */

export type KnowledgeWriteConfirmationFault = "malformed_response" | "mismatched_response";

/** The content writes whose answers this module confirms, as the contract lists them. */
export type KnowledgeContentWriteName =
  | "create_memory" | "update_memory" | "approve_memory" | "archive_memory" | "restore_memory" | "supersede_memory"
  | "create_reply" | "create_task" | "task_from_thread" | "update_task" | "update_task_state";

const id = z.string().min(1);
const revision = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const time = z.string().min(1);
const taskStatus = z.enum(["open", "in_progress", "blocked", "done", "archived"]);
const taskPriority = z.enum(["now", "next", "later"]);
const recordKind = z.enum(["thread", "reply", "task", "memory"]);

const memory = z.object({
  id, projectId: id, title: z.string(), body: z.string(), category: z.enum(["decision", "question", "note"]),
  tags: z.array(z.string()), legacyId: z.string().nullable(), sources: z.array(z.object({ kind: z.string() })),
  status: z.enum(["active", "archived", "superseded"]),
  supersededBy: z.object({ id, revision }).nullable(),
  approval: z.object({ revision, principalId: id, approvedAt: time }).nullable(),
  revision, createdBy: id, createdAt: time, updatedAt: time,
});
const reply = z.object({ id, projectId: id, threadId: id, body: z.string(), revision, createdBy: id, createdAt: time, updatedAt: time });
const task = z.object({
  id, projectId: id, title: z.string(), description: z.string(), status: taskStatus, priority: taskPriority,
  revision, createdBy: id, createdAt: time, updatedAt: time,
});
const relation = z.object({
  id, projectId: id, type: z.enum(["derived_from", "blocks", "relates_to", "supersedes"]),
  sourceKind: recordKind, sourceId: id, targetKind: recordKind, targetId: id, revision, createdBy: id, createdAt: time,
});
const derivedTask = z.object({ task, relation });
const writtenState = z.object({ task, state: taskCurrentStateSchema });

type Memory = z.output<typeof memory>;
type Task = z.output<typeof task>;
type Input = Readonly<Record<string, unknown>>;
/** One write's identity checks on its well-formed value; true when it confirms the request. */
type Confirms<T> = (value: T, input: Input, projectId: string) => boolean;

/** The revision a change leaves: the expected one plus one. */
const next = (input: Input) => typeof input.expectedRevision === "number" ? input.expectedRevision + 1 : Number.NaN;
const changed = (value: { id: string; projectId: string; revision: number }, field: string, input: Input, projectId: string) =>
  value.projectId === projectId && value.id === input[field] && value.revision === next(input);
const unapproved = (value: Memory) => value.approval === null && value.supersededBy === null;
const memoryChange = (status: Memory["status"], rest: (value: Memory, input: Input) => boolean): Confirms<Memory> =>
  (value, input, projectId) => changed(value, "memoryId", input, projectId) && value.status === status && rest(value, input);
/** A new task: revision 1, open, with the requested or default priority. */
const newTask = (value: Task, input: Input, projectId: string) =>
  value.projectId === projectId && value.revision === 1 && value.status === "open" && value.priority === (input.priority ?? "later");

/** One write's verdict on its value. */
type Verdict = (value: unknown, input: Input, projectId: string) => KnowledgeWriteConfirmationFault | null;
/** The shape check of `schema`, then the identity checks of `confirms` on the checked copy; the copy is never returned. */
const check = <S extends z.ZodType>(schema: S, confirms: Confirms<z.output<S>>): Verdict => (value, input, projectId) => {
  try {
    const parsed = (schema as z.ZodType).safeParse(value);
    if (!parsed.success) return "malformed_response";
    return confirms(parsed.data as z.output<S>, input, projectId) ? null : "mismatched_response";
  } catch {
    return "malformed_response";
  }
};

const CHECKS: Readonly<Record<KnowledgeContentWriteName, Verdict>> = Object.freeze({
  create_memory: check(memory, (value, _input, projectId) => value.projectId === projectId && value.revision === 1 && value.status === "active" && unapproved(value)),
  update_memory: check(memory, memoryChange("active", unapproved)),
  restore_memory: check(memory, memoryChange("active", unapproved)),
  archive_memory: check(memory, memoryChange("archived", unapproved)),
  // A fresh approval of exactly the new revision.
  approve_memory: check(memory, memoryChange("active", value => value.approval?.revision === value.revision && value.supersededBy === null)),
  // The approval of the superseded revision is kept, so only the replacement is checked.
  supersede_memory: check(memory, memoryChange("superseded", (value, input) =>
    value.supersededBy !== null && value.supersededBy.id === input.replacementId && value.supersededBy.revision === input.replacementRevision)),
  create_reply: check(reply, (value, input, projectId) => value.projectId === projectId && value.threadId === input.threadId && value.revision === 1),
  create_task: check(task, newTask),
  task_from_thread: check(derivedTask, ({ task: created, relation: link }, input, projectId) => newTask(created, input, projectId)
    && link.projectId === projectId && link.revision === 1 && link.id !== created.id && link.createdBy === created.createdBy
    && link.type === "derived_from" && link.sourceKind === "task" && link.sourceId === created.id
    && link.targetKind === "thread" && link.targetId === input.threadId),
  update_task: check(task, (value, input, projectId) => changed(value, "taskId", input, projectId)
    && value.status === input.status && value.priority === input.priority),
  update_task_state: check(writtenState, ({ task: updated, state }, input, projectId) => changed(updated, "taskId", input, projectId)
    && (input.status === undefined || updated.status === input.status)
    && state.taskRevision === updated.revision && state.statusAtWrite === updated.status && state.writtenAt === updated.updatedAt),
});

/**
 * The verdict on `value`, the `value` of a write's `{ value }` answer, for the
 * request `input` sent to `name` in `projectId` (see the module comment).
 */
export function knowledgeWriteConfirmationFault(name: KnowledgeContentName, input: Input, projectId: string, value: unknown): KnowledgeWriteConfirmationFault | null {
  const verdict = Object.prototype.hasOwnProperty.call(CHECKS, name) ? CHECKS[name as KnowledgeContentWriteName] : undefined;
  return verdict ? verdict(value, input, projectId) : "malformed_response";
}
