import { describe, expect, it } from "vitest";
import { backupOperationIds, type BackupOperationId } from "./backup-operations";
import { decodeBackupResult } from "./backup-results";

const COPY = "backup-3b241101-e2bb-4255-8caf-4136c566a962", OPERATION = "3b241101-e2bb-4255-8caf-4136c566a962", at = "2026-12-26T08:00:00.000Z", D = "a".repeat(64);
const copy = { id: COPY, createdAt: at, sizeBytes: 10, compatibility: "supported", verification: "verified", protected: true };
const job = { operationId: OPERATION, backupId: COPY, state: "succeeded", createdAt: at, finishedAt: at, error: null };
const restore = { operationId: OPERATION, backupId: COPY, state: "requested", createdAt: at };
const confirmed = { backupId: COPY, dataAt: at, confirmedAt: at, snapshotId: D };
const transfer = { backupId: COPY, dataAt: at, sizeBytes: 10, state: "confirmed", attempts: 1, nextAt: null, confirmedAt: at, snapshotId: D, error: null, retryGeneration: 0, reconciliation: { passes: 1, classified: 1, readReservedBytes: 0 } };
const accepted = { backupId: COPY, state: "pending", retryGeneration: 1 };
const samples: Record<BackupOperationId, Record<string, unknown>> = {
  "backup.overview": {
    policy: { destinations: [{ id: "default" }], intervalSeconds: null, retainCount: 1, retainDays: 1, maxBytes: 1, timeoutSeconds: 1, queueLimit: 1, networkActions: ["create"] },
    schedule: { nextAt: null, lastOperation: job, error: null, retention: "idle" }, copies: [copy], operations: [job],
  },
  "backup.create": job,
  "backup.preview": { backup: copy, scope: "entire-installation", applicationVersion: "0.3.0", schemaVersion: 63, attachments: 2, invalidatesCredentials: true, stopsManagedProcessesAndTests: true, needsOperatorOnHost: true },
  "backup.restore": restore, "backup.status": { kind: "restore", ...restore },
  "backup.monitor": { format: 1, observedAt: at, scheduleEnabled: true, maintenance: false, local: { dataAt: at, lastAttempt: { dataAt: at, state: "succeeded", error: null }, error: null }, remote: { enabled: false, dataAt: null, confirmedAt: null, pending: 0, error: null } },
  "backup.remote_status": { enabled: true, pending: 0, error: null, lastConfirmed: confirmed, recovery: "not-measured", destinationId: D, rebindGeneration: 0, archives: [{ destinationId: D, receipts: 1, pinned: 0, lastConfirmed: null }], transfers: [transfer] },
  "backup.remote_reupload": accepted, "backup.remote_retry": accepted,
  "backup.remote_rebind": { destinationId: D, generation: 1, archivedRepositories: 1, newTargetInitiallyProtected: false },
};
const malformed = (id: BackupOperationId, value: unknown) => expect(() => decodeBackupResult(id, value), id).toThrowError(new Error("malformed_result"));
/** Every object inside a sample, by the path to it. */
function objects(value: unknown, path: Array<string | number> = []): Array<Array<string | number>> {
  if (typeof value !== "object" || value === null) return [];
  const below = Object.entries(value).flatMap(([key, child]) => objects(child, [...path, Array.isArray(value) ? Number(key) : key]));
  return Array.isArray(value) ? below : [path, ...below];
}
function withField(sample: unknown, path: Array<string | number>, field: string) {
  const result = structuredClone(sample); let target = result as Record<string | number, unknown>;
  for (const key of path) target = target[key] as Record<string | number, unknown>;
  target[field] = "x"; return result;
}

describe("the results of the installation backups", () => {
  it.each(backupOperationIds)("%s returns a fresh copy of its DTO", id => {
    const result = decodeBackupResult(id, samples[id]); expect(result).toEqual(samples[id]); expect(result).not.toBe(samples[id]);
  });
  it.each(backupOperationIds)("%s carries no path, principal, key or repository, at any depth", id => {
    for (const path of objects(samples[id])) for (const field of ["path", "directory", "owner", "actor", "idempotencyKey", "repository", "message"]) malformed(id, withField(samples[id], path, field));
  });
  it.each(backupOperationIds)("%s refuses a missing field and another shape", id => {
    for (const field of Object.keys(samples[id])) { const partial = { ...samples[id] }; delete partial[field]; malformed(id, partial); }
    for (const value of [null, undefined, [], "x", {}]) malformed(id, value);
  });
  it("tells a create from a restore, and names no copy of a path", () => {
    expect(decodeBackupResult("backup.status", { kind: "create", ...job })).toEqual({ kind: "create", ...job });
    expect(decodeBackupResult("backup.restore", { ...restore, backupId: null })).toEqual({ ...restore, backupId: null });
    malformed("backup.status", { kind: "create", ...restore }); malformed("backup.status", { kind: "restore", ...job }); malformed("backup.create", { ...job, backupId: null });
  });
  it("accepts only the fixed codes, states, instants and bounds", () => {
    malformed("backup.create", { ...job, error: "ENOSPC /srv" }); malformed("backup.create", { ...job, state: "done" }); malformed("backup.create", { ...job, createdAt: "yesterday" });
    malformed("backup.restore", { ...restore, state: "running" }); malformed("backup.preview", { ...samples["backup.preview"], invalidatesCredentials: false });
    malformed("backup.remote_status", { ...samples["backup.remote_status"], destinationId: "rest:https://host" }); malformed("backup.remote_status", { ...samples["backup.remote_status"], recovery: "proven" });
    malformed("backup.remote_status", { ...samples["backup.remote_status"], transfers: Array.from({ length: 51 }, () => transfer) });
    malformed("backup.overview", { ...samples["backup.overview"], operations: Array.from({ length: 51 }, () => job) }); malformed("backup.overview", { ...samples["backup.overview"], copies: Array.from({ length: 1025 }, () => copy) });
    malformed("backup.remote_rebind", { ...samples["backup.remote_rebind"], newTargetInitiallyProtected: true });
  });
  it("keeps the exception of a hostile result to itself", () => {
    malformed("backup.create", new Proxy({}, { ownKeys() { throw new Error("/srv/secret"); } })); malformed("toString" as BackupOperationId, {});
  });
});
