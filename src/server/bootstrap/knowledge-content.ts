import { randomUUID } from "node:crypto";
import { isAbsolute } from "node:path";
import type { SqliteStateStore } from "../sqlite-store";
import { attachmentLimits, KnowledgeAttachmentFault, KnowledgeError, runKnowledgeAttachment, runKnowledgeContent } from "../modules/knowledge";
import { OperationError, type KnowledgeAttachmentPorts, type KnowledgeContentPorts } from "../modules/operations";
import type { KnowledgeAttachmentLimits } from "../../shared/contracts/knowledge-attachments";

/**
 * The ports of the Knowledge content family (D3-2a) over the store owner's
 * connection. Mounted (D3-2b): `buildOperationsRuntime` builds the 26
 * definitions over these ports once and registers them; its own publisher is
 * `changed`.
 *
 * - Construction touches no store method. The store's thread writer
 *   (`knowledgeThreadWriter`) is taken on the first `projectStatus` or
 *   `principal` call, inside the caller's admitted phase, and kept.
 * - `projectStatus` and `principal` are the two write-free reads of that
 *   writer, the same rows `knowledge.create_thread` reads.
 * - `id` is `randomUUID`.
 * - `changed` forwards the project and the writing operation's ID to the
 *   given publisher once and is total: a throw is swallowed and a returned
 *   rejection is absorbed. A missed refresh never turns a durable write into a
 *   failed or unknown one.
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
export function knowledgeContentPorts(store: SqliteStateStore, changed: (projectId: string, operationId: string) => unknown): KnowledgeContentPorts {
  const common = commonPorts(store, changed);
  return Object.freeze({
    ...common,
    execute(request, scope): object {
      try {
        return runKnowledgeContent(store, request, scope);
      } catch (error) {
        throw error instanceof KnowledgeError ? translated(error, CONTENT_REFUSALS) : error;
      }
    },
  } satisfies KnowledgeContentPorts);
}

/**
 * The attachment storage of the controller: the content-addressed object
 * directory and the installed policy, the same two values the legacy
 * `KnowledgeAttachmentService` owns.
 */
export interface KnowledgeAttachmentConfiguration {
  /** Absolute path of the object directory; never created or assumed here. */
  objectDirectory: string;
  limits: KnowledgeAttachmentLimits;
}

/**
 * The ports of the Knowledge attachment family (D3-2c) over the store owner's
 * connection, with the same `projectStatus`, `principal`, `id` and `changed`
 * as {@link knowledgeContentPorts} (its own lazily taken thread writer).
 *
 * - `execute` is `runKnowledgeAttachment` over the store, the configured
 *   object directory and a frozen copy of the configured limits, validated
 *   once here. Only a `KnowledgeError` and the module's typed
 *   `KnowledgeAttachmentFault` are translated, each to a fixed category and
 *   reason without its message, revision, details or cause (the violations
 *   and recovery of a capacity refusal included, and never a storage path);
 *   every other throw passes unchanged, the runner's own `OperationError`s
 *   included. The runner gives a translation after the commit point the
 *   effect `unknown` (`outcome_unknown`) and keeps its reason.
 * - Without `attachments` (no storage configured) the five definitions stay
 *   registered and `execute` refuses every call with
 *   `unavailable`/`attachments_unavailable` before touching the store or the
 *   filesystem. No directory is assumed or created.
 *
 * | `KnowledgeError` code | Category / reason |
 * | --- | --- |
 * | `not_found` | `not_found` / `resource_not_found` |
 * | `revision_conflict` | `conflict` / `revision_conflict` |
 * | `idempotency_conflict` | `conflict` / `idempotency_conflict` |
 * | `invalid_request` | `invalid_request` / `invalid_input` |
 * | `limit_exceeded` | `payload_too_large` / `limit_exceeded` |
 * | any other code | `internal` / `unexpected_knowledge_error` |
 *
 * | `KnowledgeAttachmentFault` kind | Category / reason |
 * | --- | --- |
 * | `project_archived` (a late archival of the batch check or the upload) | `conflict` / `project_archived` |
 * | `storage_unsafe` (download: unsafe path or directory mode) | `unavailable` / `attachment_storage_unsafe` |
 * | `integrity` (download: missing or damaged object, invalid stored metadata) | `internal` / `attachment_integrity` |
 * | any other kind | `internal` / `unexpected_knowledge_error` |
 *
 * Throws `TypeError` when `changed` is not a function, or when `attachments`
 * is given without an absolute `objectDirectory` or with limits outside the
 * supported policy.
 */
export function knowledgeAttachmentPorts(store: SqliteStateStore, changed: (projectId: string, operationId: string) => unknown,
  attachments?: KnowledgeAttachmentConfiguration): KnowledgeAttachmentPorts {
  const common = commonPorts(store, changed);
  const storage = attachmentStorage(attachments);
  return Object.freeze({
    ...common,
    execute(request, scope): object {
      if (storage === null) throw new OperationError("unavailable", "attachments_unavailable");
      try {
        return runKnowledgeAttachment(store, storage.objectDirectory, storage.limits, request, scope);
      } catch (error) {
        if (error instanceof KnowledgeAttachmentFault) throw faulted(error);
        throw error instanceof KnowledgeError ? translated(error, ATTACHMENT_REFUSALS) : error;
      }
    },
  } satisfies KnowledgeAttachmentPorts);
}

/** The ports both Knowledge families share. Construction touches no store method. */
function commonPorts(store: SqliteStateStore, changed: (projectId: string, operationId: string) => unknown) {
  if (typeof changed !== "function") throw new TypeError("Invalid knowledge change publisher.");
  let writer: ReturnType<SqliteStateStore["knowledgeThreadWriter"]> | undefined;
  const thread = () => writer ??= store.knowledgeThreadWriter();
  return {
    projectStatus: (projectId: string): unknown => thread().projectStatus(projectId),
    principal: (id: string): unknown => thread().principal(id),
    id: (): string => randomUUID(),
    changed(projectId: string, operationId: string): void {
      try {
        const returned: unknown = changed(projectId, operationId);
        // Never leave a rejected promise unhandled; the refresh is best effort.
        if ((typeof returned === "object" || typeof returned === "function") && returned !== null
          && typeof (returned as { then?: unknown }).then === "function") Promise.resolve(returned).catch(() => undefined);
      } catch {
        // Total: a failing subscriber never changes the outcome.
      }
    },
  };
}

/** The configured storage, read once and frozen; null when none is configured. */
function attachmentStorage(attachments: KnowledgeAttachmentConfiguration | undefined): Readonly<KnowledgeAttachmentConfiguration> | null {
  if (attachments === undefined) return null;
  const invalid = () => new TypeError("Invalid knowledge attachment configuration.");
  if (typeof attachments !== "object" || attachments === null) throw invalid();
  const { objectDirectory, limits } = attachments;
  if (typeof objectDirectory !== "string" || objectDirectory.length === 0 || objectDirectory.includes("\0") || !isAbsolute(objectDirectory)) throw invalid();
  if (typeof limits !== "object" || limits === null) throw invalid();
  let checked: KnowledgeAttachmentLimits;
  try {
    checked = attachmentLimits({ fileBytes: limits.fileBytes, projectBytes: limits.projectBytes, projectFiles: limits.projectFiles });
  } catch {
    throw invalid();
  }
  return Object.freeze({ objectDirectory, limits: Object.freeze({ fileBytes: checked.fileBytes, projectBytes: checked.projectBytes, projectFiles: checked.projectFiles }) });
}

type Refusal = readonly [category: "not_found" | "conflict" | "invalid_request" | "payload_too_large", reason: string];
/** The content family's table (D3-2b), unchanged. */
const CONTENT_REFUSALS: Readonly<Record<string, Refusal>> = Object.freeze({
  not_found: ["not_found", "resource_not_found"],
  revision_conflict: ["conflict", "revision_conflict"],
  invalid_request: ["invalid_request", "invalid_input"],
  limit_exceeded: ["payload_too_large", "limit_exceeded"],
});
/** The attachment family's table: the content table and the preflight's retry conflict. */
const ATTACHMENT_REFUSALS: Readonly<Record<string, Refusal>> = Object.freeze({
  ...CONTENT_REFUSALS,
  idempotency_conflict: ["conflict", "idempotency_conflict"],
});

type Fault = readonly [category: "conflict" | "unavailable" | "internal", reason: string];
/** The attachment family's typed faults, by kind. */
const ATTACHMENT_FAULTS: Readonly<Record<string, Fault>> = Object.freeze({
  project_archived: ["conflict", "project_archived"],
  storage_unsafe: ["unavailable", "attachment_storage_unsafe"],
  integrity: ["internal", "attachment_integrity"],
});

/** The fixed public form of an attachment fault; its kind is read as an own data property only. */
function faulted(error: KnowledgeAttachmentFault): OperationError {
  const descriptor = Object.getOwnPropertyDescriptor(error, "kind");
  const kind: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
  const fault = typeof kind === "string" && Object.prototype.hasOwnProperty.call(ATTACHMENT_FAULTS, kind) ? ATTACHMENT_FAULTS[kind] : undefined;
  return fault ? new OperationError(fault[0], fault[1]) : new OperationError("internal", "unexpected_knowledge_error");
}

/** The fixed public form of a Knowledge refusal; its code is read as an own data property only. */
function translated(error: KnowledgeError, table: Readonly<Record<string, Refusal>>): OperationError {
  const descriptor = Object.getOwnPropertyDescriptor(error, "code");
  const code: unknown = descriptor && "value" in descriptor ? descriptor.value : undefined;
  const refusal = typeof code === "string" && Object.prototype.hasOwnProperty.call(table, code) ? table[code] : undefined;
  return refusal ? new OperationError(refusal[0], refusal[1]) : new OperationError("internal", "unexpected_knowledge_error");
}
