/**
 * Knowledge probes for the provider proofs after D3-2b.
 *
 * The legacy Knowledge envelope (`/api/knowledge` with a provider cookie or a
 * bearer, `ProviderKnowledgeApplication`, `KnowledgeService.execute` and the
 * legacy `/mcp` tools) now serves only project archive, restore and runtime
 * linking and the attachment family. Every content operation, `create_thread`,
 * `project` and `projects` is `invalid_request` there, after authentication and
 * before authorization or storage. Content runs on `/api/operations/knowledge.*`.
 *
 * What the proofs still need from the legacy envelope is a write that checks
 * the caller's current `knowledge:write`, keeps the legacy idempotency record
 * (replay, conflict) and has one observable effect. The surviving project
 * status writes do exactly that: `archive_project` and `restore_project`
 * authorize `knowledge:write` (archived projects allowed), look up the legacy
 * replay, then compare-and-set the project revision and write one project
 * history row authored by the caller. An ordinary human's legacy membership
 * carries only `knowledge:read` and `knowledge:write`, so no surviving
 * attachment read is open to it; agents with an explicit grant can use
 * `attachment_policy` (`attachments:read`) as a read probe instead.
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
