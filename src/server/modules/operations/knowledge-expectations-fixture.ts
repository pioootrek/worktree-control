/**
 * Test support only: the Knowledge operations the composition is expected to
 * mount after D3-2c, declared here by hand from dispositions sections 3.8 and
 * 5.7 (rows 7.1 to 7.12, 7.15 to 7.29 and 7.33 to 7.37). Nothing is read from
 * the registry, the MCP catalogue, the contract or any production module:
 * this file imports nothing, so a test that compares production against
 * these lists compares two independent declarations.
 *
 * - `knowledge.create_thread` (row 7.23, D2b-2) is mounted separately and is
 *   listed apart from the 26 content operations (D3-2b).
 * - The five attachment operations (rows 7.33 to 7.37, D3-2c) are listed
 *   apart from the content operations too; `knowledge.create_attachment` is
 *   their one retained write.
 * - `knowledge.approve_memory` is the one `M†` Knowledge tool: the MCP
 *   catalogue lists it for full authority only. No attachment tool is `M†`.
 * - Rows 7.13 and 7.14 (`project`, `projects`) are `project.status` and
 *   `project.list`; rows 7.30 to 7.32 (`archive_project`, `restore_project`,
 *   `link_runtime`) are not mounted Knowledge operations: D3-3b replaced them
 *   with `project.archive`, `project.restore`, `registration.attach` and
 *   `registration.move`.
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

/** The five attachment operation IDs of D3-2c (rows 7.33 to 7.37) in UTF-16 code unit order. */
export const EXPECTED_KNOWLEDGE_ATTACHMENT_IDS: readonly string[] = Object.freeze([
  "knowledge.attachment",
  "knowledge.attachment_policy",
  "knowledge.attachments",
  "knowledge.check_attachment_batch",
  "knowledge.create_attachment",
]);

/**
 * Every mounted Knowledge operation ID in sorted order: the 26 content
 * operations, `knowledge.create_thread` and the five attachment operations.
 */
export const EXPECTED_KNOWLEDGE_IDS: readonly string[] = Object.freeze([
  "knowledge.approve_memory",
  "knowledge.archive_memory",
  "knowledge.attachment",
  "knowledge.attachment_policy",
  "knowledge.attachments",
  "knowledge.check_attachment_batch",
  "knowledge.check_context_export",
  "knowledge.create_attachment",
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

/** The one retained attachment write (dispositions 3.8: "mutation"); the other four attachment operations are reads. */
export const EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES: readonly string[] = Object.freeze(["knowledge.create_attachment"]);

/**
 * Every mounted Knowledge mutation in sorted order: the eleven content
 * writes, `knowledge.create_thread` and `knowledge.create_attachment`. Every
 * other mounted Knowledge operation is a read.
 */
export const EXPECTED_KNOWLEDGE_WRITES: readonly string[] = Object.freeze([
  "knowledge.approve_memory",
  "knowledge.archive_memory",
  "knowledge.create_attachment",
  "knowledge.create_memory",
  "knowledge.create_reply",
  "knowledge.create_task",
  "knowledge.create_thread",
  "knowledge.restore_memory",
  "knowledge.supersede_memory",
  "knowledge.task_from_thread",
  "knowledge.update_memory",
  "knowledge.update_task",
  "knowledge.update_task_state",
]);

/** The one Knowledge operation listed and dispatched on MCP for full authority only. */
export const EXPECTED_KNOWLEDGE_FULL_AUTHORITY_ONLY: readonly string[] = Object.freeze(["knowledge.approve_memory"]);

/**
 * Every Knowledge MCP tool name in the catalogue's order (by operation ID),
 * `knowledge_create_thread` and the five attachment tools included.
 */
export const EXPECTED_KNOWLEDGE_TOOLS: readonly string[] = Object.freeze([
  "knowledge_approve_memory",
  "knowledge_archive_memory",
  "knowledge_attachment",
  "knowledge_attachment_policy",
  "knowledge_attachments",
  "knowledge_check_attachment_batch",
  "knowledge_check_context_export",
  "knowledge_create_attachment",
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
 * Every legacy `/api/knowledge` and `/mcp` Knowledge name, all retired: the
 * 26 content suffixes, `create_thread`, `project` and `projects` (#08 of
 * D3-2b), the five attachment names (#11 of D3-2c) and the last three,
 * `archive_project`, `restore_project` and `link_runtime` (D3-3b), which
 * left with the `/api/knowledge` route itself. None is a `/mcp` tool any
 * longer, and `/api/knowledge` answers `404 not_found` before admission for
 * every name.
 */
export const RETIRED_LEGACY_KNOWLEDGE_OPERATIONS: readonly string[] = Object.freeze([
  "memories", "memory", "create_memory", "update_memory", "approve_memory", "archive_memory", "restore_memory", "supersede_memory",
  "search", "task_context", "check_context_export", "export_context", "project", "projects", "threads", "reply", "thread", "replies",
  "tasks", "task", "relations", "history", "create_thread", "create_reply", "create_task", "task_from_thread", "update_task",
  "task_state", "update_task_state",
  "attachments", "attachment_policy", "check_attachment_batch", "attachment", "create_attachment",
  "archive_project", "restore_project", "link_runtime",
]);

/**
 * Consistency of the declarations among themselves (never against
 * production): sorted, counted, disjoint and related as stated above. Throws
 * an `Error` naming the first broken rule.
 */
export function checkKnowledgeExpectations(): void {
  const fail = (rule: string): never => { throw new Error(`Knowledge expectation fixture: ${rule}`); };
  const sorted = (list: readonly string[]) => list.every((each, index) => index === 0 || list[index - 1] < each);
  const sameSet = (left: readonly string[], right: readonly string[]) => [...left].sort().join() === [...right].sort().join();
  if (EXPECTED_KNOWLEDGE_CONTENT_IDS.length !== 26 || !sorted(EXPECTED_KNOWLEDGE_CONTENT_IDS)) fail("26 sorted content IDs");
  if (EXPECTED_KNOWLEDGE_ATTACHMENT_IDS.length !== 5 || !sorted(EXPECTED_KNOWLEDGE_ATTACHMENT_IDS)) fail("five sorted attachment IDs");
  if (EXPECTED_KNOWLEDGE_ATTACHMENT_IDS.some(id => EXPECTED_KNOWLEDGE_CONTENT_IDS.includes(id))) fail("attachment IDs apart from content IDs");
  if (EXPECTED_KNOWLEDGE_IDS.length !== 32 || !sorted(EXPECTED_KNOWLEDGE_IDS)) fail("32 sorted Knowledge IDs");
  if (!sameSet(EXPECTED_KNOWLEDGE_IDS, [...EXPECTED_KNOWLEDGE_CONTENT_IDS, "knowledge.create_thread", ...EXPECTED_KNOWLEDGE_ATTACHMENT_IDS])) {
    fail("content IDs, create_thread and attachment IDs");
  }
  if (EXPECTED_KNOWLEDGE_CONTENT_WRITES.length !== 11 || !sorted(EXPECTED_KNOWLEDGE_CONTENT_WRITES)
    || !EXPECTED_KNOWLEDGE_CONTENT_WRITES.every(id => EXPECTED_KNOWLEDGE_CONTENT_IDS.includes(id))) fail("eleven sorted content writes");
  if (EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES.join() !== "knowledge.create_attachment"
    || !EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES.every(id => EXPECTED_KNOWLEDGE_ATTACHMENT_IDS.includes(id))) fail("one attachment write");
  if (EXPECTED_KNOWLEDGE_WRITES.length !== 13 || !sorted(EXPECTED_KNOWLEDGE_WRITES)
    || !sameSet(EXPECTED_KNOWLEDGE_WRITES, [...EXPECTED_KNOWLEDGE_CONTENT_WRITES, "knowledge.create_thread", ...EXPECTED_KNOWLEDGE_ATTACHMENT_WRITES])) {
    fail("13 sorted Knowledge writes");
  }
  if (EXPECTED_KNOWLEDGE_FULL_AUTHORITY_ONLY.join() !== "knowledge.approve_memory") fail("approve_memory alone is full authority only");
  if (EXPECTED_KNOWLEDGE_TOOLS.join() !== EXPECTED_KNOWLEDGE_IDS.map(id => `knowledge_${id.slice("knowledge.".length)}`).join()) fail("one tool per ID in ID order");
  if (EXPECTED_KNOWLEDGE_AGENT_TOOLS.length !== 31) fail("31 agent tools");
  if (RETIRED_LEGACY_KNOWLEDGE_OPERATIONS.length !== 37 || new Set(RETIRED_LEGACY_KNOWLEDGE_OPERATIONS).size !== 37) fail("37 distinct retired names");
  if (!EXPECTED_KNOWLEDGE_IDS.every(id => RETIRED_LEGACY_KNOWLEDGE_OPERATIONS.includes(id.slice("knowledge.".length)))) fail("every mounted suffix retired");
  if (RETIRED_LEGACY_KNOWLEDGE_OPERATIONS.slice(-3).join() !== "archive_project,restore_project,link_runtime"
    || RETIRED_LEGACY_KNOWLEDGE_OPERATIONS.slice(-3).some(name => EXPECTED_KNOWLEDGE_IDS.includes(`knowledge.${name}`))) fail("the last three retired names, never mounted");
}
