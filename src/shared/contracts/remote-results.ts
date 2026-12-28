import { z } from "zod";
import { copyConfigurationData } from "./configuration-fields";
import { isRemoteOperationId, REMOTE_LIST_LIMIT, WORKER_MAX_PRESETS, type RemoteOperationId } from "./remote-operations";
import { remoteCommitSha, remoteIdentifier, remotePollResultSchema, remoteProjectId, remoteReportResultSchema, remoteReportSchema } from "./remote-verification";

/**
 * Release DTOs of the remote verification (D3-12). Browser-safe. No result
 * carries a credential, a host path, or who submitted a request: `own` says
 * whether the caller did.
 */

/** 200 lines of 2000 characters, escaped, exceed the ordinary response. */
export const REMOTE_LOGS_BYTES = 768 * 1024;

const instant = z.string().max(32).refine(value => Number.isFinite(Date.parse(value)));
const requestPhase = z.enum(["pending", "assigned", "completed", "cancelled"]);
const presets = z.array(remoteIdentifier).max(WORKER_MAX_PRESETS);
const request = z.strictObject({
  requestId: remoteIdentifier, projectId: remoteProjectId, workerId: remoteIdentifier, commitSha: remoteCommitSha, presetId: remoteIdentifier,
  phase: requestPhase, createdAt: instant,
});
const attempt = z.strictObject({
  attemptId: remoteIdentifier,
  phase: z.enum(["assigned", "preparing", "running", "succeeded", "failed", "cancel_requested", "cancelled", "uncertain"]),
  executedCommitSha: remoteCommitSha.nullable(), failureKind: z.enum(["setup", "execution"]).nullable(), errorCode: remoteIdentifier.nullable(),
  acceptedAt: instant, lastReportedAt: instant, finishedAt: instant.nullable(),
});
/** What `get` and `list` release of a request alike. */
const requestState = request.extend({
  updatedAt: instant, own: z.boolean(), cancellationRequested: z.boolean(),
  /** The attempt has no confirmed end and the worker is silent or lost track of it. Never repeated automatically. */
  executionUncertain: z.boolean(),
  attempt: attempt.nullable(),
}).strict();

const resultSchemas = {
  "remote_verification.submit": request,
  "remote_verification.get": requestState.extend({
    workerLastContactAt: instant.nullable(),
    /** The latest accepted report without its output, which `remote_verification.get_logs` returns. */
    report: remoteReportSchema.omit({ logs: true }).nullable(),
  }).strict(),
  /** No total: `nextCursor` is the last item's ID when there are more, or null. */
  "remote_verification.list": z.strictObject({ items: z.array(requestState).max(REMOTE_LIST_LIMIT), nextCursor: remoteIdentifier.nullable() }),
  "remote_verification.get_logs": z.strictObject({
    requestId: remoteIdentifier, attemptId: remoteIdentifier.nullable(), sequence: z.number().int().min(1).max(8).nullable(),
    logs: z.array(z.string().max(2000)).max(200),
  }),
  "remote_verification.cancel": z.strictObject({ requestId: remoteIdentifier, phase: requestPhase, cancellationRequested: z.boolean() }),
  "worker.poll": remotePollResultSchema,
  "worker.report": remoteReportResultSchema,
  "worker.register": z.strictObject({
    workerId: remoteIdentifier, name: z.string().min(1).max(120), projectId: remoteProjectId, presetIds: presets,
    accountId: z.string().min(1).max(160).nullable(), generation: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  }),
};
type RemoteResults = { [K in RemoteOperationId]: z.output<(typeof resultSchemas)[K]> };
export type RemoteResult<N extends RemoteOperationId> = RemoteResults[N];

/** Decodes one result, on both sides of the wire. The message is one fixed code. */
export function decodeRemoteResult<N extends RemoteOperationId>(id: N, raw: unknown): RemoteResult<N> {
  try {
    if (isRemoteOperationId(id)) {
      const schema: z.ZodType = resultSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "result"));
      if (result.success) return result.data as RemoteResult<N>;
    }
  } catch {
    // Never propagate a stored value.
  }
  throw new Error("invalid_remote_result");
}

/**
 * A worker of a project in `project.status` (not in its compact form), for a
 * caller with `tests:run` there: what `remote_verification.submit` can name.
 */
export const projectWorkerSchema = z.strictObject({
  workerId: remoteIdentifier, name: z.string().min(1).max(120), presetIds: presets.min(1),
  lastContactAt: instant.nullable(), connected: z.boolean(),
  /** Whether its executor may take new work of this project now, by its current role and the active mode. */
  ready: z.boolean(),
  /** Only with `workers:manage`. Null: the worker acts as the installation. */
  accountId: z.string().min(1).max(160).nullable().optional(),
});
export type ProjectWorker = z.output<typeof projectWorkerSchema>;
/** One request of `remote_verification.list`; `remote_verification.get` adds its report. */
export type RemoteRequestItem = RemoteResult<"remote_verification.list">["items"][number];
