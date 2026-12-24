/**
 * The project, queue and capacity resources of `/mcp/operations` (dispositions row 1.R): read
 * views of `project.list`, `project.status`, `project.worktrees`, `test_queue.read` and
 * `capacity.read`, with no operation or permission of their own. Their URIs keep the
 * `worktree-switcher://` scheme from before the product rename, as stable a
 * client contract as tool names.
 *
 * Pure data and string mapping only. The adapter owns dispatch, authorization
 * and release; nothing here reads the controller or decides access.
 */

/** The root: a read of the first `project.list` page with its default limit. */
export const PROJECTS_RESOURCE_URI = "worktree-switcher://projects";
export const TEST_QUEUE_RESOURCE_URI = "worktree-switcher://tests/queue";
export const CAPACITY_RESOURCE_URI = "worktree-switcher://capacity";
const PROJECT_RESOURCE_PREFIX = `${PROJECTS_RESOURCE_URI}/`;
/** The one `project.list` page size of a `resources/list` request. */
export const PROJECT_RESOURCE_LIST_LIMIT = 50;
export const PROJECT_RESOURCE_MIME_TYPE = "application/json";

/** The two templates, advertised under the describe witness like the tool catalogue. */
export const OPERATIONS_MCP_RESOURCE_TEMPLATES = Object.freeze([
  Object.freeze({
    uriTemplate: `${PROJECT_RESOURCE_PREFIX}{projectId}/status`, name: "project-status", mimeType: PROJECT_RESOURCE_MIME_TYPE,
    description: "One project's status, as project_status without compact. The projectId is taken exactly as written.",
  }),
  Object.freeze({
    uriTemplate: `${PROJECT_RESOURCE_PREFIX}{projectId}/worktrees`, name: "project-worktrees", mimeType: PROJECT_RESOURCE_MIME_TYPE,
    description: "The discovered Git worktrees of one project, as project_worktrees with projectId alone; every read discovers. The projectId is taken exactly as written.",
  }),
]);

/** The operation an exact resource URI reads, and its raw input. */
export type ProjectResourceTarget = Readonly<
  | { operation: "project.list" | "test_queue.read" | "capacity.read"; input: Readonly<Record<string, never>> }
  | { operation: "project.status" | "project.worktrees"; input: Readonly<{ projectId: string }> }
>;

/**
 * The view an exact URI names, or `null` for every other string. The string is
 * compared as written: no URL parsing, decoding, case folding, trailing slash,
 * query or fragment, and no alias. Between the prefix and the view's last
 * segment exactly one segment is taken raw as `projectId`; the operation's
 * `parse` is its one validation (`invalid_project_id`), and a registration ID
 * is never resolved as a project.
 */
export function projectResourceTarget(uri: string): ProjectResourceTarget | null {
  if (uri === TEST_QUEUE_RESOURCE_URI) return Object.freeze({ operation: "test_queue.read" as const, input: Object.freeze({}) });
  if (uri === CAPACITY_RESOURCE_URI) return Object.freeze({ operation: "capacity.read" as const, input: Object.freeze({}) });
  if (uri === PROJECTS_RESOURCE_URI) return Object.freeze({ operation: "project.list" as const, input: Object.freeze({}) });
  if (!uri.startsWith(PROJECT_RESOURCE_PREFIX)) return null;
  const rest = uri.slice(PROJECT_RESOURCE_PREFIX.length), slash = rest.indexOf("/");
  if (slash < 0 || rest.indexOf("/", slash + 1) >= 0) return null;
  const projectId = rest.slice(0, slash), view = rest.slice(slash + 1);
  if (view === "status") return Object.freeze({ operation: "project.status" as const, input: Object.freeze({ projectId }) });
  if (view === "worktrees") return Object.freeze({ operation: "project.worktrees" as const, input: Object.freeze({ projectId }) });
  return null;
}

/** The raw `project.list` input of one `resources/list` request: the fixed page size and the client's cursor, if any. */
export function projectResourceListInput(cursor: string | undefined): Readonly<{ limit: number; cursor?: string }> {
  return Object.freeze(cursor === undefined ? { limit: PROJECT_RESOURCE_LIST_LIMIT } : { limit: PROJECT_RESOURCE_LIST_LIMIT, cursor });
}

export interface ProjectResourceEntry { uri: string; name: string; mimeType: string; description?: string }

/**
 * A `resources/list` result from one released `project.list` page. The root,
 * queue and capacity entries lead the first page only. Reads authorize independently.
 * Each visible item with a
 * project ID, archived ones included, gives its status URI then its worktrees
 * URI; a parentless registration (`projectId: null`) gives none. `nextCursor`
 * is the page's own, omitted at the end. Throws on a page that is not the
 * released shape.
 */
export function projectResourceListing(page: unknown, first: boolean): { resources: ProjectResourceEntry[]; nextCursor?: string } {
  const { items, nextCursor } = (typeof page === "object" && page !== null ? page : {}) as { items?: unknown; nextCursor?: unknown };
  if (!Array.isArray(items) || (nextCursor !== null && typeof nextCursor !== "string")) throw new TypeError("invalid project list page");
  const resources: ProjectResourceEntry[] = first
    ? [{ uri: PROJECTS_RESOURCE_URI, name: "projects", mimeType: PROJECT_RESOURCE_MIME_TYPE,
      description: "The first page of the projects you can read, as project_list with its default limit." },
      { uri: TEST_QUEUE_RESOURCE_URI, name: "test-queue", mimeType: PROJECT_RESOURCE_MIME_TYPE,
        description: "Parallel test limit and usage, as test_queue_read." },
      { uri: CAPACITY_RESOURCE_URI, name: "server-capacity", mimeType: PROJECT_RESOURCE_MIME_TYPE,
        description: "Global managed-server limit and usage, as capacity_read." }]
    : [];
  for (const item of items as unknown[]) {
    const { projectId, name } = (typeof item === "object" && item !== null ? item : {}) as { projectId?: unknown; name?: unknown };
    if (projectId === null) continue;
    if (typeof projectId !== "string" || typeof name !== "string") throw new TypeError("invalid project list item");
    for (const view of ["status", "worktrees"] as const) {
      resources.push({ uri: `${PROJECT_RESOURCE_PREFIX}${projectId}/${view}`, name: `${name} ${view}`, mimeType: PROJECT_RESOURCE_MIME_TYPE });
    }
  }
  return nextCursor === null ? { resources } : { resources, nextCursor };
}

/** A `resources/read` result: one entry, the requested URI and the DTO's JSON text, nothing else. */
export function projectResourceContents(uri: string, text: string): { contents: [{ uri: string; mimeType: string; text: string }] } {
  return { contents: [{ uri, mimeType: PROJECT_RESOURCE_MIME_TYPE, text }] };
}
