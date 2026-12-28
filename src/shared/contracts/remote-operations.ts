import { z } from "zod";
import { copyConfigurationData } from "./configuration-fields";
import { remoteCommitSha, remoteIdentifier, remotePollSchema, remoteProjectId, remoteReportEnvelopeSchema } from "./remote-verification";

/**
 * D3-12, dispositions 3.12: verification of a pushed commit on another
 * machine, and the machines that do it. Browser-safe.
 *
 * No input names a principal of the caller, a credential or a session. The
 * idempotency key is the runner's request option. `accountId` of
 * `worker.register` names the agent account the worker signs in with; it is
 * required in account mode and refused in open and token mode, where the
 * worker acts as the installation.
 */

export const REMOTE_INVALID_INPUT = "invalid_remote_input";
/** The `mappings` of a worker's configuration have the same two bounds. */
export const WORKER_MAX_PRESETS = 16;
export const WORKER_MAX_PROJECTS = 16;
export const PROJECT_MAX_WORKERS = 16;
export const INSTALLATION_MAX_WORKERS = 64;
/** A worker polls every second. One silent for longer is shown as disconnected. */
export const WORKER_CONTACT_MS = 30_000;
/** One page of `remote_verification.list`. */
export const REMOTE_LIST_LIMIT = 20;

const unique = (values: readonly string[]) => new Set(values).size === values.length;
const label = z.string().min(1).max(120).refine(value => value.trim() === value && !/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value));
const accountId = z.string().min(1).max(160);

export const remoteSchemas = Object.freeze({
  "remote_verification.submit": z.strictObject({ projectId: remoteProjectId, workerId: remoteIdentifier, commitSha: remoteCommitSha, presetId: remoteIdentifier }),
  "remote_verification.get": z.strictObject({ requestId: remoteIdentifier }),
  "remote_verification.get_logs": z.strictObject({ requestId: remoteIdentifier }),
  /**
   * The project's requests, newest first. `mine` keeps those of the calling
   * principal, which is the shared installation in open and token mode.
   * False is the same as absent for both booleans. Without `succeeded`, paging
   * reaches the whole history. `succeeded` searches only the 200 newest
   * requests after the cursor that match the project, worker and principal, and
   * keeps those completed with a successful latest attempt under the current
   * generation of an active worker. An empty page or a null `nextCursor` then
   * says nothing about older successes, and a success says nothing about the
   * worker's present registration, presets or connection.
   * `cursor` is the `nextCursor` of the previous page of the same search; any
   * other ID is refused as `invalid_cursor`.
   */
  "remote_verification.list": z.strictObject({
    projectId: remoteProjectId, mine: z.boolean().optional(), workerId: remoteIdentifier.optional(), succeeded: z.boolean().optional(), cursor: remoteIdentifier.optional(),
  }),
  "remote_verification.cancel": z.strictObject({ requestId: remoteIdentifier }),
  "worker.poll": remotePollSchema,
  "worker.report": remoteReportEnvelopeSchema,
  /**
   * One project per call; the worker keeps its other projects. An empty
   * `presetIds` withdraws the project from the worker. `replaceExecutor` must
   * be true to give an existing worker another executor: its unfinished work
   * then ends as uncertain.
   */
  "worker.register": z.strictObject({
    projectId: remoteProjectId, workerId: remoteIdentifier, name: label, presetIds: z.array(remoteIdentifier).max(WORKER_MAX_PRESETS).refine(unique),
    accountId: accountId.optional(), replaceExecutor: z.boolean().optional(),
  }),
});

export type RemoteOperationId = keyof typeof remoteSchemas;
export const remoteOperationIds = Object.freeze(Object.keys(remoteSchemas) as RemoteOperationId[]);
/** The machine protocol: the worker listener serves these two and no other surface does. */
export const workerProtocolIds = Object.freeze(["worker.poll", "worker.report"] as const satisfies readonly RemoteOperationId[]);
export type WorkerProtocolId = (typeof workerProtocolIds)[number];
export const remoteMutationIds = Object.freeze(["remote_verification.submit", "remote_verification.cancel", "worker.register"] as const satisfies readonly RemoteOperationId[]);
type RemoteInputs = { [K in RemoteOperationId]: z.output<(typeof remoteSchemas)[K]> };
export type RemoteInput<N extends RemoteOperationId> = RemoteInputs[N];

export function isRemoteOperationId(id: unknown): id is RemoteOperationId {
  return typeof id === "string" && Object.prototype.hasOwnProperty.call(remoteSchemas, id);
}

/** Validates one input. The message is one fixed code: never the input or a Zod issue. */
export function parseRemoteInput<N extends RemoteOperationId>(id: N, raw: unknown): RemoteInput<N> {
  try {
    if (isRemoteOperationId(id)) {
      const schema: z.ZodType = remoteSchemas[id];
      const result = schema.safeParse(copyConfigurationData(raw, "input"));
      if (result.success) return result.data as RemoteInput<N>;
    }
  } catch {
    // Never propagate input, including a proxy's exception or a Zod issue.
  }
  throw new Error(REMOTE_INVALID_INPUT);
}
