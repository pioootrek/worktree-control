/** The refusals of the broker. Each is a fixed code; nothing of a request, a worker or a report reaches a message. */
export type RemoteVerificationErrorCode =
  | "remote_request_not_found" | "remote_request_unmapped" | "invalid_cursor"
  | "project_archived" | "worker_unavailable" | "preset_unavailable"
  | "worker_not_registered" | "not_assigned"
  | "stale_report" | "report_conflict" | "invalid_evidence" | "invalid_transition" | "cleanup_unconfirmed" | "cancellation_not_requested"
  | "worker_account_required" | "worker_account_not_supported" | "worker_account_unavailable" | "worker_executor_differs"
  | "worker_project_limit" | "project_worker_limit" | "installation_worker_limit";

export class RemoteVerificationError extends Error {
  constructor(readonly code: RemoteVerificationErrorCode) {
    super(code);
    this.name = "RemoteVerificationError";
  }
}
