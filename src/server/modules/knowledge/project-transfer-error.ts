import { KnowledgeError, type KnowledgeErrorCode } from "./knowledge-error";

/** What a transfer refuses with when "malformed" is not the whole answer. The message stays inside the controller: it may name records of the bundle. */
export type ProjectTransferReason =
  | "transfer_directory_unusable" | "export_destination_exists"
  | "bundle_unsupported" | "bundle_integrity" | "bundle_unexpected_entry"
  | "bundle_author_missing" | "bundle_project_mismatch" | "bundle_record_conflict"
  | "project_exists" | "project_archived" | "project_limit" | "revision_exhausted";

export class ProjectTransferError extends KnowledgeError {
  constructor(readonly reason: ProjectTransferReason, message: string, code: KnowledgeErrorCode = "invalid_request") {
    super(code, message);
    this.name = "ProjectTransferError";
  }
}
