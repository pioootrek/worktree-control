import { dirname } from "node:path";
import type { KnowledgeAttachmentLimits } from "@/shared/contracts/knowledge-attachments";
import type { ProjectTransferId, ProjectTransferResult } from "@/shared/contracts/project-transfer";
import { databaseAdmissionFailure } from "../database-admission";
import {
  KnowledgeError, prepareProjectExport, prepareProjectImport, ProjectTransferError,
  type KnowledgeProjectExportManifest, type ProjectTransferReason,
} from "../modules/knowledge";
import { OperationError, type PreparedProjectTransfer, type ProjectTransferPorts } from "../modules/operations";
import type { LogWriter } from "../log-writer";
import type { SqliteStateStore } from "../sqlite-store";

export interface ProjectTransferOptions {
  /** The object directory and the installed policy of the attachment family. */
  storage: { objectDirectory: string; limits: KnowledgeAttachmentLimits };
  /** Recorded in the manifest of an export. */
  applicationVersion: string;
  /** The controller's state directory. An export is refused in it, as in the data directory. */
  stateDirectory: string;
  now(): number;
  logs: Pick<LogWriter, "controller">;
  /** The publishers of `project.create` and of the Knowledge writes. */
  projectCreated(projectId: string, operationId: string): void;
  knowledgeChanged(projectId: string, operationId: string): void;
}

const CATEGORY = {
  transfer_directory_unusable: "invalid_request", export_destination_exists: "conflict",
  bundle_unsupported: "invalid_request", bundle_integrity: "invalid_request", bundle_unexpected_entry: "invalid_request",
  bundle_author_missing: "conflict", bundle_project_mismatch: "conflict", bundle_record_conflict: "conflict",
  project_exists: "conflict", project_archived: "conflict", project_limit: "conflict", revision_exhausted: "conflict",
} as const satisfies Record<ProjectTransferReason, string>;

function result(manifest: KnowledgeProjectExportManifest): ProjectTransferResult<"project.create_from_import"> {
  const { threads, replies, tasks, memories, relations, attachments, importSources, history } = manifest.counts;
  return {
    projectId: manifest.projectId, format: manifest.formatVersion,
    counts: { threads, replies, tasks, memories, relations, attachments, importSources, history },
    bytes: manifest.attachments.reduce((sum, item) => sum + item.size, manifest.data.size),
  };
}

/**
 * The ports of the three transfer operations (D3-10b) over the store, the
 * installation's attachment storage and the host's files. One transfer runs at
 * a time: it may hold a whole project in memory.
 */
export function projectTransferPorts(store: SqliteStateStore, options: ProjectTransferOptions): ProjectTransferPorts {
  const { objectDirectory, limits } = options.storage;
  let running = false;

  /** Fixed codes only: a message of the module or of the filesystem may name a path or a record. */
  const refused = (operation: ProjectTransferId, error: unknown): unknown => {
    if (error instanceof ProjectTransferError) return new OperationError(CATEGORY[error.reason], error.reason);
    if (error instanceof KnowledgeError) {
      if (error.code === "limit_exceeded") return new OperationError("payload_too_large", "transfer_limit_exceeded");
      if (error.code === "not_found") return new OperationError("not_found", "resource_not_found");
      return operation === "knowledge.project_export" ? new OperationError("conflict", "project_not_exportable") : new OperationError("invalid_request", "bundle_invalid");
    }
    if (error instanceof OperationError || databaseAdmissionFailure(error)) return error;
    const code: unknown = (error as NodeJS.ErrnoException | null)?.code;
    options.logs.controller("operations.project_transfer_failed", { operationId: operation, code: typeof code === "string" && /^[A-Z][A-Z0-9_]{0,63}$/.test(code) ? code : null });
    return new OperationError("unavailable", "transfer_failed");
  };

  return {
    principal: id => store.knowledgeThreadWriter().principal(id),

    async prepare({ operation, input }, signal): Promise<PreparedProjectTransfer> {
      if (running) throw new OperationError("busy", "transfer_in_progress");
      running = true;
      const transfer = {
        limits, signal, clock: () => new Date(options.now()).toISOString(),
        admit: <T>(read: () => T) => store.admission.run(read, { signal }),
      };
      const completing = (complete: PreparedProjectTransfer["complete"]): PreparedProjectTransfer["complete"] => scope => {
        try { return complete(scope); } catch (error) { throw refused(operation, error); }
      };
      try {
        if (operation === "knowledge.project_export") {
          const prepared = await prepareProjectExport(store, input.projectId, input.directory, objectDirectory, { ...transfer, applicationVersion: options.applicationVersion,
            closedDirectories: [dirname(store.canonicalDatabasePath), options.stateDirectory] });
          return {
            complete: completing(({ commit }) => { prepared.publish(commit); return result(prepared.manifest); }),
            release() {
              running = false;
              try { prepared.discard(); } catch { options.logs.controller("operations.project_transfer_cleanup_failed", { operationId: operation }); }
            },
          };
        }
        const destination = operation === "knowledge.project_import" ? { projectId: input.projectId } : null;
        const { manifest, snapshot } = await prepareProjectImport(store, input.directory, objectDirectory, destination, transfer);
        return {
          complete: completing(({ author, at, commit }) => {
            store.checkKnowledgeProjectImport(snapshot, { destination, limits });
            commit();
            const counts = store.importKnowledgeProject(snapshot, { destination, limits, author, at });
            return destination ? { ...result(manifest), ...counts } : result(manifest);
          }),
          release() { running = false; },
        };
      } catch (error) {
        running = false;
        if (signal?.aborted) throw new OperationError("unavailable", "request_cancelled", { retry: "retry" });
        throw refused(operation, error);
      }
    },

    changed(operation, projectId) {
      if (operation === "project.create_from_import") options.projectCreated(projectId, operation);
      if (operation === "knowledge.project_import") options.knowledgeChanged(projectId, operation);
    },
  };
}
