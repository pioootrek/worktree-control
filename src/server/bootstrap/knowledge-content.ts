import { randomUUID } from "node:crypto";
import type { SqliteStateStore } from "../sqlite-store";
import { KnowledgeError, runKnowledgeContent } from "../modules/knowledge";
import { OperationError, type KnowledgeContentPorts } from "../modules/operations";

/**
 * The ports of the Knowledge content family (D3-2a) over the store owner's
 * connection. Unmounted: nothing in production calls it yet, and the
 * composition registers none of the 26 definitions until the client switch
 * (D3-2b). Its tests build `createKnowledgeContentOperations` over it.
 *
 * - `projectStatus` and `principal` are the two write-free reads of the
 *   store's thread writer (`knowledgeThreadWriter`), the same rows
 *   `knowledge.create_thread` reads.
 * - `id` is `randomUUID`.
 * - `changed` wraps the given publisher so that it is total: a throw is
 *   swallowed and a returned rejection is absorbed. A missed refresh never
 *   turns a durable write into a failed or unknown one.
 * - `execute` is `runKnowledgeContent` over the store. Only a
 *   `KnowledgeError` is translated, to a fixed category and reason without
 *   its message, revision or details. Every other throw passes unchanged,
 *   including the `OperationError` of `scope.commit` and the module's
 *   `TypeError`s. The operation has already refused an archived project as
 *   `conflict`/`project_archived` before it calls `execute`.
 *
 * | `KnowledgeError` code | Category / reason |
 * | --- | --- |
 * | `not_found` | `not_found` / `resource_not_found` |
 * | `revision_conflict` | `conflict` / `revision_conflict` |
 * | `invalid_request` | `invalid_request` / `invalid_input` |
 * | `limit_exceeded` | `payload_too_large` / `limit_exceeded` |
 * | any other code | `internal` / `unexpected_knowledge_error` |
 *
 * Throws `TypeError` when `changed` is not a function.
 */
export function knowledgeContentPorts(store: SqliteStateStore, changed: (projectId: string) => void): KnowledgeContentPorts {
  if (typeof changed !== "function") throw new TypeError("Invalid knowledge change publisher.");
  const writer = store.knowledgeThreadWriter();
  return Object.freeze({
    projectStatus: (projectId: string): unknown => writer.projectStatus(projectId),
    principal: (id: string): unknown => writer.principal(id),
    id: (): string => randomUUID(),
    changed(projectId: string): void {
      try {
        const returned: unknown = changed(projectId);
        // Never leave a rejected promise unhandled; the refresh is best effort.
        if ((typeof returned === "object" || typeof returned === "function") && returned !== null
          && typeof (returned as { then?: unknown }).then === "function") Promise.resolve(returned).catch(() => undefined);
      } catch {
        // Total: a failing subscriber never changes the outcome.
      }
    },
    execute(request, scope): object {
      try {
        return runKnowledgeContent(store, request, scope);
      } catch (error) {
        throw error instanceof KnowledgeError ? translated(error) : error;
      }
    },
  } satisfies KnowledgeContentPorts);
}

/** The fixed public form of a Knowledge refusal; its code is read as an own data property only. */
function translated(error: KnowledgeError): OperationError {
  const descriptor = Object.getOwnPropertyDescriptor(error, "code");
  const code: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
  switch (code) {
    case "not_found": return new OperationError("not_found", "resource_not_found");
    case "revision_conflict": return new OperationError("conflict", "revision_conflict");
    case "invalid_request": return new OperationError("invalid_request", "invalid_input");
    case "limit_exceeded": return new OperationError("payload_too_large", "limit_exceeded");
    default: return new OperationError("internal", "unexpected_knowledge_error");
  }
}
