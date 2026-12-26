import type { InstallationPermission } from "../../src/shared/contracts/operations";
import {
  backupMutationIds, backupOfflineOnlyIds, isBackupOperationId, parseBackupInput, type BackupInput, type BackupOperationId,
} from "../../src/shared/contracts/backup-operations";
import { decodeBackupResult, type BackupCopyDto, type BackupJobDto, type BackupResult, type RestoreJobDto } from "../../src/shared/contracts/backup-results";
import { systemRefusal, type RetainedAnswers, type SystemAnswer, type SystemOutcome } from "./system-fixture";

/**
 * The fixture's installation backups (D3-11), one decision for both dashboards' fixtures, made as the runner does
 * (`operations/backups.ts`, `bootstrap/backups.ts`): the writes carry an idempotency key and the reads none, everything
 * needs `backups:manage`, and `--backup-ui-actions` (`policy.networkActions`) limits the writes. A request stays
 * readable by its ID and by its own key. Every answer passes the shared result decoder. Nothing runs by itself: a test
 * moves a job, a transfer or a restore on, and says with `gone` that the controller stopped. Every text is synthetic.
 */

export interface BackupCall {
  operation: BackupOperationId;
  body: unknown;
  idempotencyKey: string | null;
  authorization: string | null;
  productToken: string | null;
  coordination: string | null;
}

type Overview = BackupResult<"backup.overview">;
type Remote = BackupResult<"backup.remote_status">;
export type FixtureTransfer = Remote["transfers"][number];

export interface FixtureBackups {
  calls: BackupCall[];
  policy: Overview["policy"];
  schedule: Overview["schedule"];
  /** Newest first. */
  copies: BackupCopyDto[];
  /** The requests for a copy, newest first. */
  jobs: BackupJobDto[];
  restores: RestoreJobDto[];
  /** The request each key was given to. */
  keys: Map<string, { request: "create" | "restore"; operationId: string }>;
  remote: Remote;
  /** Copies an earlier repository holds a receipt of: only these can be sent again. */
  archived: string[];
  /** What the preview finds in a copy. */
  holds: { applicationVersion: string; schemaVersion: number; attachments: number };
  /** The controller stopped: no request is answered any more. */
  gone: boolean;
  /** The moment every answer is given at; the test's own clock when it has one. */
  now: () => number;
  /** Replaces the decision for one admitted call; null leaves it to the store. It may wait first. */
  override: ((call: BackupCall) => SystemOutcome | null | Promise<SystemOutcome | null>) | null;
}

const padded = (n: number) => String(n).padStart(12, "0");
export const backupId = (n: number) => `backup-00000000-0000-4000-8000-${padded(n)}`;
export const requestId = (n: number) => `0be7a710-0000-4000-8000-${padded(n)}`;
const digest = (n: number) => n.toString(16).padStart(64, "0");
const AT = "2026-10-01T00:00:00.000Z";

export const backupCopy = (n: number, change: Partial<BackupCopyDto> = {}): BackupCopyDto =>
  ({ id: backupId(n), createdAt: AT, sizeBytes: 100_000, compatibility: "supported", verification: "verified", protected: true, ...change });
export const backupJob = (n: number, change: Partial<BackupJobDto> = {}): BackupJobDto => {
  const state = change.state ?? "succeeded";
  return { operationId: requestId(n), backupId: backupId(n), state, createdAt: AT, finishedAt: state === "queued" || state === "running" ? null : AT, error: null, ...change };
};
export const remoteTransfer = (n: number, change: Partial<FixtureTransfer> = {}): FixtureTransfer => {
  const confirmed = (change.state ?? "confirmed") === "confirmed";
  return {
    backupId: backupId(n), dataAt: AT, sizeBytes: 100_000, state: "confirmed", attempts: 1, nextAt: null, confirmedAt: confirmed ? AT : null, snapshotId: confirmed ? digest(n) : null,
    error: null, retryGeneration: 0, reconciliation: null, ...change,
  };
};
/** Transfers to a configured repository; the newest confirmed one is the last confirmation. */
export function remoteOf(transfers: FixtureTransfer[], change: Partial<Remote> = {}): Remote {
  const last = transfers.filter(({ state }) => state === "confirmed").sort((a, b) => (a.dataAt < b.dataAt ? 1 : -1))[0];
  return {
    enabled: true, pending: transfers.filter(({ state }) => state !== "confirmed").length, error: transfers.some(({ error }) => error !== null) ? "remote_failed" : null,
    lastConfirmed: last ? { backupId: last.backupId, dataAt: last.dataAt, confirmedAt: last.confirmedAt!, snapshotId: last.snapshotId! } : null,
    recovery: "not-measured", destinationId: digest(0xd1), rebindGeneration: 0, archives: [], transfers, ...change,
  };
}

/** A destination, both actions allowed over the network, no schedule and one verified copy; no transfer off this host. */
export const createBackups = (): FixtureBackups => ({
  calls: [],
  policy: { destinations: [{ id: "default" }], intervalSeconds: null, retainCount: 30, retainDays: 30, maxBytes: 1024 ** 3, timeoutSeconds: 300, queueLimit: 4, networkActions: ["create", "restore"] },
  schedule: { nextAt: null, lastOperation: null, error: null, retention: "idle" },
  copies: [backupCopy(2)], jobs: [], restores: [], keys: new Map(),
  remote: { ...remoteOf([]), enabled: false, destinationId: null }, archived: [],
  holds: { applicationVersion: "0.3.0", schemaVersion: 62, attachments: 12 },
  gone: false, now: () => Date.now(), override: null,
});

export const isBackupOperation = (operation: string): operation is BackupOperationId => isBackupOperationId(operation);
const isWrite = (operation: BackupOperationId) => (backupMutationIds as readonly string[]).includes(operation);
const IDEMPOTENCY_KEY = /^[A-Za-z0-9._:-]{1,128}$/;

export async function answerBackups(state: FixtureBackups, call: BackupCall, refused: SystemAnswer | null, permissions: () => ReadonlySet<InstallationPermission>,
  retained: RetainedAnswers, errors: string[]): Promise<SystemAnswer | "abort"> {
  if (state.gone) return "abort";
  const { operation, body, idempotencyKey: key } = call;
  const write = isWrite(operation);
  if (refused) {
    const error = (refused.json as { error?: object }).error;
    return !write || refused.status === 401 || !error ? refused : { status: refused.status, json: { error: { ...error, effect: "not_started" } } };
  }
  let input: BackupInput<BackupOperationId>;
  try {
    if (write ? key === null || !IDEMPOTENCY_KEY.test(key) : key !== null) throw new Error("key");
    if ((backupOfflineOnlyIds as readonly string[]).includes(operation) || Object.hasOwn(body as object, "path")) throw new Error("operator only");
    input = parseBackupInput(operation, body);
  } catch {
    errors.push(`Backup operation ${operation} request outside the contract ${JSON.stringify(body).slice(0, 512)}`);
    return systemRefusal("invalid_request", 400, "invalid_backup_input", write ? "not_started" : null);
  }
  const fingerprint = JSON.stringify(body);
  const earlier = write ? retained.get(key!) : undefined;
  if (earlier) return earlier.operation === operation && earlier.body === fingerprint ? earlier.answer : systemRefusal("conflict", 409, "idempotency_conflict");
  const decide = (): SystemAnswer => {
    const answer = permissions().has("backups:manage") ? decideBackups(state, operation, input, key) : systemRefusal("forbidden", 403, "permission_denied", write ? "not_started" : null);
    if (answer.status !== 200) return answer;
    try { decodeBackupResult(operation, answer.json); } catch {
      errors.push(`Fixture answer of ${operation} refused by the result decoder`);
      return systemRefusal("unavailable", 503, "invalid_fixture_answer", null);
    }
    const copy = structuredClone(answer);
    if (write) retained.set(key!, { operation, body: fingerprint, answer: copy });
    return copy;
  };
  const outcome = (await state.override?.(call)) ?? null;
  if (state.gone) return "abort";
  if (outcome === null) return decide();
  if (outcome === "abort" || !("commit" in outcome)) return outcome;
  decide();
  return outcome.deliver;
}

function decideBackups(state: FixtureBackups, operation: BackupOperationId, input: BackupInput<BackupOperationId>, key: string | null): SystemAnswer {
  const effect = isWrite(operation) ? "not_started" : null;
  const ok = (json: BackupResult<BackupOperationId>): SystemAnswer => ({ status: 200, json });
  const conflict = (reason: string) => systemRefusal("conflict", 409, reason, effect);
  const missing = () => systemRefusal("not_found", 404, "backup_not_found", effect);
  const { policy, remote } = state;
  const at = () => new Date(state.now()).toISOString();
  const copyOf = (id: string) => state.copies.find(copy => copy.id === id);
  const requests = state.jobs.length + state.restores.length;
  switch (operation) {
    case "backup.overview": return ok({ policy, schedule: state.schedule, copies: state.copies, operations: state.jobs.slice(0, 50) });
    case "backup.preview": {
      const copy = copyOf((input as BackupInput<"backup.preview">).backupId);
      if (!copy) return missing();
      if (copy.compatibility !== "supported") return conflict("backup_invalid");
      return ok({ backup: { ...copy, verification: "verified" }, scope: "entire-installation", ...state.holds, invalidatesCredentials: true, stopsManagedProcessesAndTests: true, needsOperatorOnHost: true });
    }
    case "backup.status": {
      const { operationId, idempotencyKey, request } = input as BackupInput<"backup.status">;
      const named = idempotencyKey === undefined ? undefined : state.keys.get(idempotencyKey);
      const id = operationId ?? (named?.request === request ? named?.operationId : undefined);
      const job = state.jobs.find(entry => entry.operationId === id);
      if (job) return ok({ kind: "create", ...job });
      const restore = state.restores.find(entry => entry.operationId === id);
      return restore ? ok({ kind: "restore", ...restore }) : missing();
    }
    case "backup.remote_status": return ok(remote);
    case "backup.create": {
      if (!policy.networkActions.includes("create")) return conflict("backup_policy");
      if (policy.destinations.length === 0) return conflict("backup_destination_not_configured");
      const job = backupJob(100 + requests, { state: "queued", createdAt: at() });
      state.jobs.unshift(job);
      state.keys.set(key!, { request: "create", operationId: job.operationId });
      return ok(job);
    }
    case "backup.restore": {
      const { backupId: id } = input as BackupInput<"backup.restore">;
      if (!policy.networkActions.includes("restore")) return conflict("backup_policy");
      if (!copyOf(id!)) return missing();
      const restore: RestoreJobDto = { operationId: requestId(500 + requests), backupId: id!, state: "requested", createdAt: at() };
      state.restores.unshift(restore);
      state.keys.set(key!, { request: "restore", operationId: restore.operationId });
      return ok(restore);
    }
    case "backup.remote_reupload":
    case "backup.remote_retry": {
      const { backupId: id, generation } = input as BackupInput<"backup.remote_retry"> & { generation?: number };
      if (!policy.networkActions.includes("create")) return conflict("backup_policy");
      if (!remote.enabled) return conflict("remote_backup_not_configured");
      let transfer = remote.transfers.find(entry => entry.backupId === id);
      if (operation === "backup.remote_reupload" && !transfer) {
        const copy = copyOf(id);
        if (!copy || !state.archived.includes(id)) return missing();
        transfer = remoteTransfer(0, { backupId: id, dataAt: copy.createdAt!, sizeBytes: copy.sizeBytes!, state: "pending", attempts: 0, nextAt: state.now() });
        remote.transfers.unshift(transfer);
        remote.pending += 1;
      }
      if (!transfer) return missing();
      if (operation === "backup.remote_retry" && generation! > transfer.retryGeneration && transfer.state !== "confirmed") {
        if (generation !== transfer.retryGeneration + 1) return conflict("backup_invalid");
        if (transfer.state === "running") return systemRefusal("busy", 503, "backup_busy", effect);
        Object.assign(transfer, { retryGeneration: generation, attempts: 0, state: "pending", nextAt: state.now() });
      }
      return ok({ backupId: id, state: transfer.state, retryGeneration: transfer.retryGeneration });
    }
    case "backup.monitor": {
      const last = state.jobs.find(({ finishedAt }) => finishedAt !== null);
      return ok({
        format: 1, observedAt: at(), scheduleEnabled: policy.intervalSeconds !== null, maintenance: false,
        local: { dataAt: state.jobs.find(({ state: outcome }) => outcome === "succeeded")?.createdAt ?? null, lastAttempt: last ? { dataAt: last.createdAt, state: last.state, error: last.error } : null, error: state.schedule.error },
        remote: { enabled: remote.enabled, dataAt: remote.lastConfirmed?.dataAt ?? null, confirmedAt: remote.lastConfirmed?.confirmedAt ?? null, pending: remote.pending, error: remote.error },
      });
    }
  }
  return systemRefusal("conflict", 409, "backup_offline_required", effect);
}
