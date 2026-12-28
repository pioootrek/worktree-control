import type { DatabaseAdmission } from "@/server/database-admission";
import type { AuthenticationProviderRuntime } from "@/server/modules/authentication";
import type { ProviderSessionActor } from "@/server/modules/identity";

/**
 * Knowledge probes for the provider proofs after D3-3b.
 *
 * The legacy Knowledge envelope is retired with no alias: `/api/knowledge`
 * (cookie and bearer), `ProviderKnowledgeApplication`, `KnowledgeService`, the
 * isolated proof composition that bound them and the legacy `/mcp` Knowledge
 * tools. A provider cookie on `/api/knowledge` is the browser surface's
 * unknown route (401 `invalid_credential`, no provider authentication); any
 * other request there is 404 `not_found` after the fixed cookie, credential
 * and boundary refusals, before admission or a handler. `legacyStatusWrite`
 * and `retiredContentWrite` are the bodies the retirement probes send.
 *
 * The write the HTTP proofs exercise instead is the replacement of the old
 * status writes: `project.archive` and `project.restore` on
 * `/api/operations`. Each requires `project:manage` on the project (the
 * `maintainer` role from the role writer), the observed revision, keeps the
 * operations idempotency record (replay, `idempotency_conflict`) and has one
 * observable effect: the project revision and one project history row
 * authored by the caller. Starting from a fresh project (revision 1, active),
 * archive at odd revisions and restore at even ones keeps every write in a
 * sequence valid: `projectStatusChange` picks the operation from the expected
 * revision.
 *
 * The proofs of runtime-issued provider actors (`runtime.authenticate`) have
 * no write left: nothing takes such an actor and writes Knowledge.
 * `currentProviderActor` asks, in one admitted phase, what the browser
 * routes ask before they serve a session: is this actor still current on the
 * runtime that issued it (`isCurrentProviderSession`). It adds no check of
 * its own and says nothing about roles.
 */
export type ProjectStatusOperation = "project.archive" | "project.restore";
export interface ProjectStatusChange {
  operation: ProjectStatusOperation;
  input: { projectId: string; expectedRevision: number };
}

export function projectStatusChange(projectId: string, expectedRevision = 1): ProjectStatusChange {
  return { operation: expectedRevision % 2 === 1 ? "project.archive" : "project.restore", input: { projectId, expectedRevision } };
}

/** The project's stored status and revision after `writes` successful status writes from a fresh project. */
export function afterStatusWrites(writes: number) {
  return { status: writes % 2 === 1 ? "archived" : "active", revision: 1 + writes } as const;
}

/** The released answer of `project.archive` or `project.restore` after `writes` successful writes. */
export function statusChanged(projectId: string, writes: number) {
  return { project: { projectId, ...afterStatusWrites(writes) } };
}

/** The retired route of the legacy envelope (D3-3b). */
export const RETIRED_KNOWLEDGE_ROUTE = "/api/knowledge";

/** A legacy status write as the retired envelope took it: archive at odd revisions, restore at even ones. */
export function legacyStatusWrite(projectId: string, idempotencyKey: string, expectedRevision = 1) {
  return { operation: expectedRevision % 2 === 1 ? "archive_project" : "restore_project", input: { projectId, expectedRevision, idempotencyKey } };
}

/** A content write the legacy envelope stopped serving in D3-2b: a valid `create_task` input. */
export function retiredContentWrite(projectId: string, idempotencyKey = "retired-content") {
  return { operation: "create_task", input: { projectId, title: "Retired", description: "Must not be written", idempotencyKey } };
}

/** The account of an actor that is current on `runtime`, or a refusal with the code `invalid_credential`. */
export function currentProviderActor(admission: DatabaseAdmission, runtime: Pick<AuthenticationProviderRuntime, "isCurrentProviderSession">,
  actor: ProviderSessionActor, now: () => string = () => new Date().toISOString()) {
  return admission.run(() => {
    if (!runtime.isCurrentProviderSession(actor, now())) throw Object.assign(new Error("The provider actor is not current."), { code: "invalid_credential" });
    return { principal: { id: actor.principalId, kind: actor.principalKind } };
  });
}
