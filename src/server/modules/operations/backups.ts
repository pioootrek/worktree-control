import { BACKUP_INVALID_INPUT, parseBackupInput, type BackupInput, type BackupOperationId } from "@/shared/contracts/backup-operations";
import { decodeBackupResult, type BackupResult } from "@/shared/contracts/backup-results";
import type { BackupOperationPorts, BackupRequestIdentity } from "./backup-ports";
import type { CurrentAuthority } from "./authentication-context";
import { durablePrincipal } from "./decide";
import { OperationError } from "./errors";
import type { AdmittedCommitScope, IdleCommitScope, MutationOperation, QueryOperation, ReadOperation } from "./operation";
import { installation, type OperationRequirement, type ResourceRef } from "./requirements";
import { synchronous } from "./synchronous";

type Result<N extends BackupOperationId> = BackupResult<N>;
type Read<N extends BackupOperationId> = ReadOperation<BackupInput<N>, Result<N>, Result<N>>;
type Query<N extends BackupOperationId> = QueryOperation<BackupInput<N>, Result<N>, Result<N>, BackupInput<N>>;
type Mutation<N extends BackupOperationId> = MutationOperation<BackupInput<N>, Result<N>, Result<N>>;

export interface BackupOperations {
  readonly "backup.overview": Read<"backup.overview">;
  readonly "backup.create": Mutation<"backup.create">;
  readonly "backup.preview": Query<"backup.preview">;
  readonly "backup.restore": Mutation<"backup.restore">;
  readonly "backup.status": Read<"backup.status">;
  readonly "backup.monitor": Read<"backup.monitor">;
  readonly "backup.remote_status": Read<"backup.remote_status">;
  readonly "backup.remote_reupload": Mutation<"backup.remote_reupload">;
  readonly "backup.remote_retry": Mutation<"backup.remote_retry">;
  readonly "backup.remote_rebind": Mutation<"backup.remote_rebind">;
}

/** Above the longest `--backup-timeout-seconds`, which bounds the check itself (`LONG_QUERIES`). */
export const BACKUP_PREVIEW_MS = 3_660_000;

/** Reads and transfers of the controller that runs; the offline CLI has none. */
const runningOnly = Object.freeze(["worker", "offline"] as const);
const notWorker = Object.freeze(["worker"] as const);
/** Changes the binding under the exclusive lock, so no listener serves it (OPEN-11). */
const offlineOnly = Object.freeze(["api", "mcp", "worker", "unix"] as const);
const requirement: OperationRequirement = { require: installation("backups:manage") };
const resources = (): Record<string, ResourceRef> => ({});
const invalidResult = () => new OperationError("internal", "invalid_backup_result");
const unavailable = (): never => { throw new OperationError("unavailable", "backups_unavailable"); };

function parse<N extends BackupOperationId>(id: N) {
  return (raw: unknown): BackupInput<N> => {
    try { return parseBackupInput(id, raw); } catch { throw new OperationError("invalid_request", BACKUP_INVALID_INPUT); }
  };
}

/** Decoded on every release, replays included. An adapter's result never reaches an error. */
function checked<N extends BackupOperationId>(id: N, raw: unknown): Result<N> {
  const value = synchronous(raw, "backups_not_synchronous");
  try { return decodeBackupResult(id, value); } catch { throw invalidResult(); }
}

const isLocal = (authority: CurrentAuthority) => authority.actor.kind === "operator";
function identity(scope: AdmittedCommitScope | IdleCommitScope): BackupRequestIdentity {
  if (scope.requestKey === undefined) throw new OperationError("internal", "request_key_missing");
  return Object.freeze({ owner: durablePrincipal(scope.authority), key: scope.requestKey, local: isLocal(scope.authority) });
}
/** A host path is the local operator's to name; a network caller names a configured destination or a catalogued copy. */
function pathAllowed(input: { path?: string }, authority: CurrentAuthority): void {
  if (input.path !== undefined && !isLocal(authority)) throw new OperationError("forbidden", "backup_path_not_permitted");
}

/**
 * D3-11, dispositions 9: copies of the whole installation, its replacement by
 * one of them, and the encrypted transfer. Every operation needs
 * `backups:manage` of the installation. An accepted copy and an accepted
 * restore keep their principal, which is decided on again before the
 * irreversible step.
 */
export function createBackupOperations(configured: BackupOperationPorts | undefined): BackupOperations {
  const ports = () => configured ?? unavailable();
  const base = { resources, requirement } as const;

  const overview: Read<"backup.overview"> = {
    ...base, id: "backup.overview", kind: "read", excludedListeners: runningOnly, parse: parse("backup.overview"),
    publicKeys: ["policy", "schedule", "copies", "operations"],
    read: () => ports().overview(),
    project: value => checked("backup.overview", value),
  };
  const create: Mutation<"backup.create"> = {
    ...base, id: "backup.create", kind: "mutation", excludedListeners: notWorker, retain: true, parse: parse("backup.create"),
    publicKeys: ["operationId", "backupId", "state", "createdAt", "finishedAt", "error", "limit"],
    effect: {
      mode: "admitted", commitPoint: "declared",
      run(input, scope: AdmittedCommitScope) {
        pathAllowed(input, scope.authority);
        return checked("backup.create", ports().create(input, identity(scope), scope.commit));
      },
    },
    project: value => checked("backup.create", value),
  };
  const preview: Query<"backup.preview"> = {
    ...base, id: "backup.preview", kind: "query", excludedListeners: runningOnly, parse: parse("backup.preview"), timeoutMs: BACKUP_PREVIEW_MS,
    publicKeys: ["backup", "scope", "applicationVersion", "schemaVersion", "attachments", "invalidatesCredentials", "stopsManagedProcessesAndTests", "needsOperatorOnHost"],
    plan: input => input,
    async work({ backupId }, signal) {
      const value = checked("backup.preview", await ports().preview(backupId, signal));
      if (value.backup.id !== backupId) throw invalidResult();
      return value;
    },
    project: value => checked("backup.preview", value),
  };
  const restore: Mutation<"backup.restore"> = {
    ...base, id: "backup.restore", kind: "mutation", excludedListeners: notWorker, retain: true, parse: parse("backup.restore"),
    publicKeys: ["operationId", "backupId", "state", "createdAt"],
    effect: {
      mode: "idle", commitPoint: "declared",
      async run(input, scope: IdleCommitScope) {
        pathAllowed(input, scope.authority);
        const value = checked("backup.restore", await ports().restore(input, identity(scope), scope.commit, scope.signal));
        if (value.backupId !== (input.backupId ?? null)) throw invalidResult();
        return value;
      },
    },
    project: value => checked("backup.restore", value),
  };
  const status: Read<"backup.status"> = {
    ...base, id: "backup.status", kind: "read", excludedListeners: runningOnly, parse: parse("backup.status"),
    publicKeys: ["kind", "operationId", "backupId", "state", "createdAt", "finishedAt", "error", "limit"] as (keyof Result<"backup.status"> & string)[],
    read({ operationId, idempotencyKey, request }, scope) {
      const value = checked("backup.status", ports().status(operationId !== undefined ? { operationId }
        : { owner: durablePrincipal(scope.authority), key: idempotencyKey!, request: request! }));
      if (operationId !== undefined ? value.operationId !== operationId : value.kind !== request) throw invalidResult();
      return value;
    },
    project: value => checked("backup.status", value),
  };
  const monitor: Read<"backup.monitor"> = {
    ...base, id: "backup.monitor", kind: "read", excludedListeners: runningOnly, parse: parse("backup.monitor"),
    publicKeys: ["format", "observedAt", "scheduleEnabled", "maintenance", "local", "remote"],
    read: () => ports().monitor(),
    project: value => checked("backup.monitor", value),
  };
  const remoteStatus: Read<"backup.remote_status"> = {
    ...base, id: "backup.remote_status", kind: "read", excludedListeners: runningOnly, parse: parse("backup.remote_status"),
    publicKeys: ["enabled", "pending", "error", "lastConfirmed", "recovery", "destinationId", "rebindGeneration", "archives", "transfers"],
    read: () => ports().remoteStatus(),
    project: value => checked("backup.remote_status", value),
  };
  function transfer<N extends "backup.remote_reupload" | "backup.remote_retry">(id: N, run: (input: BackupInput<N>, local: boolean, commit: () => void) => Result<N>): Mutation<N> {
    return {
      ...base, id, kind: "mutation", excludedListeners: runningOnly, retain: true, parse: parse(id),
      publicKeys: ["backupId", "state", "retryGeneration"],
      effect: {
        mode: "admitted", commitPoint: "declared",
        run(input: BackupInput<N>, scope: AdmittedCommitScope) {
          const value = checked(id, run(input, isLocal(scope.authority), scope.commit));
          if (value.backupId !== input.backupId) throw invalidResult();
          return value;
        },
      },
      project: value => checked(id, value),
    };
  }
  const rebind: Mutation<"backup.remote_rebind"> = {
    ...base, id: "backup.remote_rebind", kind: "mutation", excludedListeners: offlineOnly, retain: true, parse: parse("backup.remote_rebind"),
    publicKeys: ["destinationId", "generation", "archivedRepositories", "newTargetInitiallyProtected"],
    effect: {
      mode: "idle", commitPoint: "declared",
      async run(input, scope: IdleCommitScope) {
        const value = checked("backup.remote_rebind", await ports().remoteRebind(input, scope.commit));
        if (value.generation !== input.generation) throw invalidResult();
        return value;
      },
    },
    project: value => checked("backup.remote_rebind", value),
  };

  return Object.freeze({
    "backup.overview": Object.freeze(overview),
    "backup.create": Object.freeze(create),
    "backup.preview": Object.freeze(preview),
    "backup.restore": Object.freeze(restore),
    "backup.status": Object.freeze(status),
    "backup.monitor": Object.freeze(monitor),
    "backup.remote_status": Object.freeze(remoteStatus),
    "backup.remote_reupload": Object.freeze(transfer("backup.remote_reupload", (input, local, commit) => ports().remoteReupload(input, local, commit))),
    "backup.remote_retry": Object.freeze(transfer("backup.remote_retry", (input, local, commit) => ports().remoteRetry(input, local, commit))),
    "backup.remote_rebind": Object.freeze(rebind),
  });
}
