/**
 * Test support only: the Knowledge operations the composition is expected to
 * mount after D3-2b, declared here by hand from dispositions sections 3.8 and
 * 5.7 (rows 7.1 to 7.12 and 7.15 to 7.29). Nothing is read from the registry,
 * the MCP catalogue, the contract or any production module: this file imports
 * nothing, so a test that compares production against these lists compares
 * two independent declarations.
 *
 * - `knowledge.create_thread` (row 7.23, D2b-2) is mounted separately and is
 *   listed apart from the 26 content operations.
 * - `knowledge.approve_memory` is the one `M†` Knowledge tool: the MCP
 *   catalogue lists it for full authority only.
 * - Rows 7.13 and 7.14 (`project`, `projects`) are `project.status` and
 *   `project.list`; rows 7.30 to 7.37 are not content operations.
 */

/** The 26 content operation IDs in UTF-16 code unit order, as `OperationRegistry.ids()` sorts them. */
export const EXPECTED_KNOWLEDGE_CONTENT_IDS: readonly string[] = Object.freeze([
  "knowledge.approve_memory",
  "knowledge.archive_memory",
  "knowledge.check_context_export",
  "knowledge.create_memory",
  "knowledge.create_reply",
  "knowledge.create_task",
  "knowledge.export_context",
  "knowledge.history",
  "knowledge.memories",
  "knowledge.memory",
  "knowledge.relations",
  "knowledge.replies",
  "knowledge.reply",
  "knowledge.restore_memory",
  "knowledge.search",
  "knowledge.supersede_memory",
  "knowledge.task",
  "knowledge.task_context",
  "knowledge.task_from_thread",
  "knowledge.task_state",
  "knowledge.tasks",
  "knowledge.thread",
  "knowledge.threads",
  "knowledge.update_memory",
  "knowledge.update_task",
  "knowledge.update_task_state",
]);

/** Every mounted Knowledge operation ID, `knowledge.create_thread` in its sorted place among the 26. */
export const EXPECTED_KNOWLEDGE_IDS: readonly string[] = Object.freeze([
  "knowledge.approve_memory",
  "knowledge.archive_memory",
  "knowledge.check_context_export",
  "knowledge.create_memory",
  "knowledge.create_reply",
  "knowledge.create_task",
  "knowledge.create_thread",
  "knowledge.export_context",
  "knowledge.history",
  "knowledge.memories",
  "knowledge.memory",
  "knowledge.relations",
  "knowledge.replies",
  "knowledge.reply",
  "knowledge.restore_memory",
  "knowledge.search",
  "knowledge.supersede_memory",
  "knowledge.task",
  "knowledge.task_context",
  "knowledge.task_from_thread",
  "knowledge.task_state",
  "knowledge.tasks",
  "knowledge.thread",
  "knowledge.threads",
  "knowledge.update_memory",
  "knowledge.update_task",
  "knowledge.update_task_state",
]);

/** The eleven retained content writes in sorted order (dispositions 3.8: "mutation"). */
export const EXPECTED_KNOWLEDGE_CONTENT_WRITES: readonly string[] = Object.freeze([
  "knowledge.approve_memory",
  "knowledge.archive_memory",
  "knowledge.create_memory",
  "knowledge.create_reply",
  "knowledge.create_task",
  "knowledge.restore_memory",
  "knowledge.supersede_memory",
  "knowledge.task_from_thread",
  "knowledge.update_memory",
  "knowledge.update_task",
  "knowledge.update_task_state",
]);

/** The one Knowledge operation listed and dispatched on MCP for full authority only. */
export const EXPECTED_KNOWLEDGE_FULL_AUTHORITY_ONLY: readonly string[] = Object.freeze(["knowledge.approve_memory"]);

/** Every Knowledge MCP tool name in the catalogue's order (by operation ID), `knowledge_create_thread` included. */
export const EXPECTED_KNOWLEDGE_TOOLS: readonly string[] = Object.freeze([
  "knowledge_approve_memory",
  "knowledge_archive_memory",
  "knowledge_check_context_export",
  "knowledge_create_memory",
  "knowledge_create_reply",
  "knowledge_create_task",
  "knowledge_create_thread",
  "knowledge_export_context",
  "knowledge_history",
  "knowledge_memories",
  "knowledge_memory",
  "knowledge_relations",
  "knowledge_replies",
  "knowledge_reply",
  "knowledge_restore_memory",
  "knowledge_search",
  "knowledge_supersede_memory",
  "knowledge_task",
  "knowledge_task_context",
  "knowledge_task_from_thread",
  "knowledge_task_state",
  "knowledge_tasks",
  "knowledge_thread",
  "knowledge_threads",
  "knowledge_update_memory",
  "knowledge_update_task",
  "knowledge_update_task_state",
]);

/** The Knowledge MCP tools a caller without full authority sees: all but `knowledge_approve_memory`. */
export const EXPECTED_KNOWLEDGE_AGENT_TOOLS: readonly string[] = Object.freeze(EXPECTED_KNOWLEDGE_TOOLS.filter(name => name !== "knowledge_approve_memory"));

/**
 * The legacy `/api/knowledge` and `/mcp` names #08 retires in D3-2b: the 26
 * content suffixes, `create_thread`, `project` and `projects`. Each answers an
 * authenticated envelope with `400 invalid_request` and no effect, and none
 * is a `/mcp` tool any longer.
 */
export const RETIRED_LEGACY_KNOWLEDGE_OPERATIONS: readonly string[] = Object.freeze([
  "memories", "memory", "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "search", "task_context", "check_context_export", "export_context", "project", "projects", "threads", "reply", "thread", "replies",
  "tasks", "task", "relations", "history", "create_thread", "create_reply", "create_task", "task_from_thread", "update_task",
  "task_state", "update_task_state",
]);

/** The eight legacy names that stay on `/api/knowledge` and `/mcp` until D3-3 and D3-2c. */
export const REMAINING_LEGACY_KNOWLEDGE_OPERATIONS: readonly string[] = Object.freeze([
  "archive_project", "restore_project", "link_runtime", "attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment",
]);

/**
 * Consistency of the declarations among themselves (never against
 * production): sorted, counted, disjoint and related as stated above. Throws
 * an `Error` naming the first broken rule.
 */
export function checkKnowledgeExpectations(): void {
  const fail = (rule: string): never => { throw new Error(`Knowledge expectation fixture: ${rule}`); };
  const sorted = (list: readonly string[]) => list.every((each, index) => index === 0 || list[index - 1] < each);
  if (EXPECTED_KNOWLEDGE_CONTENT_IDS.length !== 26 || !sorted(EXPECTED_KNOWLEDGE_CONTENT_IDS)) fail("26 sorted content IDs");
  if (EXPECTED_KNOWLEDGE_IDS.length !== 27 || !sorted(EXPECTED_KNOWLEDGE_IDS)) fail("27 sorted Knowledge IDs");
  if (EXPECTED_KNOWLEDGE_IDS.filter(id => id !== "knowledge.create_thread").join() !== EXPECTED_KNOWLEDGE_CONTENT_IDS.join()) fail("content IDs plus create_thread");
  if (EXPECTED_KNOWLEDGE_CONTENT_WRITES.length !== 11 || !sorted(EXPECTED_KNOWLEDGE_CONTENT_WRITES)
    || !EXPECTED_KNOWLEDGE_CONTENT_WRITES.every(id => EXPECTED_KNOWLEDGE_CONTENT_IDS.includes(id))) fail("eleven sorted content writes");
  if (EXPECTED_KNOWLEDGE_TOOLS.join() !== EXPECTED_KNOWLEDGE_IDS.map(id => `knowledge_${id.slice("knowledge.".length)}`).join()) fail("one tool per ID in ID order");
  if (EXPECTED_KNOWLEDGE_AGENT_TOOLS.length !== 26) fail("26 agent tools");
  if (RETIRED_LEGACY_KNOWLEDGE_OPERATIONS.length !== 29 || new Set(RETIRED_LEGACY_KNOWLEDGE_OPERATIONS).size !== 29) fail("29 distinct retired names");
  if (!EXPECTED_KNOWLEDGE_IDS.every(id => RETIRED_LEGACY_KNOWLEDGE_OPERATIONS.includes(id.slice("knowledge.".length)))) fail("every mounted suffix retired");
  if (REMAINING_LEGACY_KNOWLEDGE_OPERATIONS.length !== 8 || REMAINING_LEGACY_KNOWLEDGE_OPERATIONS.some(name => RETIRED_LEGACY_KNOWLEDGE_OPERATIONS.includes(name))) fail("eight remaining names");
}
