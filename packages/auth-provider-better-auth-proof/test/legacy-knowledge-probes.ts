/**
 * Knowledge probes for the provider proofs after D3-2c.
 *
 * The legacy Knowledge envelope (`/api/knowledge` with a provider cookie or a
 * bearer, `ProviderKnowledgeApplication`, `KnowledgeService.execute` and the
 * legacy `/mcp` tools) now serves only project archive, restore and runtime
 * linking. Every content operation, `create_thread`, `project`, `projects`
 * (D3-2b) and the attachment family (D3-2c) is `invalid_request` there, after
 * authentication and before authorization or storage. Content and attachments
 * run on `/api/operations/knowledge.*`. No legacy read and no legacy
 * attachment tool survives.
 *
 * What the proofs still need from the legacy envelope is a write that checks
 * the caller's current `knowledge:write`, keeps the legacy idempotency record
 * (replay, conflict) and has one observable effect. The surviving project
 * status writes do exactly that: `archive_project` and `restore_project`
 * authorize `knowledge:write` (archived projects allowed), look up the legacy
 * replay, then compare-and-set the project revision and write one project
 * history row authored by the caller. They are the only probes here.
 *
 * Each successful status write advances the revision by one. Starting from a
 * fresh project (revision 1, active), archive at odd revisions and restore at
 * even ones keeps every write in a sequence valid: `projectStatusWrite` picks
 * the operation from the expected revision unless one is named.
 */
export type ProjectStatusOperation = "archive_project" | "restore_project";
export interface ProjectStatusWrite {
  operation: ProjectStatusOperation;
  input: { projectId: string; expectedRevision: number; idempotencyKey: string };
}

export function projectStatusWrite(projectId: string, idempotencyKey: string, expectedRevision = 1,
  operation: ProjectStatusOperation = expectedRevision % 2 === 1 ? "archive_project" : "restore_project"): ProjectStatusWrite {
  return { operation, input: { projectId, expectedRevision, idempotencyKey } };
}

/** The project's stored status and revision after `writes` successful status writes from a fresh project. */
export function afterStatusWrites(writes: number) {
  return { status: writes % 2 === 1 ? "archived" : "active", revision: 1 + writes } as const;
}

/**
 * A content write the legacy envelope no longer serves (D3-2b): a valid
 * `create_task` input, so only the retired name can refuse it.
 */
export function retiredContentWrite(projectId: string, idempotencyKey = "retired-content") {
  return { operation: "create_task", input: { projectId, title: "Retired", description: "Must not be written", idempotencyKey } };
}
