import type Database from "better-sqlite3";

/**
 * Remote verification rows as the releases before step 63 wrote them: remote
 * identities, workers bound to a worker principal, and the grants of both.
 * No product writer creates them any more. The rows are the old writers';
 * their audit events are not written. Test-only, at any schema version.
 */
export function legacyRemote(database: Database.Database) {
  /** Step 63 moved the remote identity of a request to its own column. */
  const identityColumn = () => database.prepare("SELECT 1 FROM pragma_table_info('remote_verification_requests') WHERE name='identity_project_id'").get() ? "identity_project_id" : "project_id";
  return {
    identity: (id: string, name = id, options: { sourceRemote?: string; status?: "active" | "revoked" } = {}): void => {
      database.prepare(`INSERT INTO remote_project_identities(id,name,source_remote,status) VALUES(?,?,?,?)
        ON CONFLICT(id) DO UPDATE SET name=excluded.name,status=excluded.status`).run(id, name, options.sourceRemote ?? "origin", options.status ?? "active");
    },
    worker: (id: string, principalId: string, name = id, status: "active" | "revoked" = "active"): void => {
      database.prepare("INSERT INTO remote_workers(id,principal_id,name,status,last_contact_at) VALUES(?,?,?,?,NULL)").run(id, principalId, name, status);
    },
    principalGrant: (principalId: string, identity: string, permissions: readonly string[], revokedAt: string | null = null): void => {
      database.prepare("INSERT INTO remote_principal_project_grants(principal_id,project_id,permissions_json,revoked_at) VALUES(?,?,?,?)")
        .run(principalId, identity, JSON.stringify(permissions), revokedAt);
    },
    workerGrant: (workerId: string, identity: string, registrationId: string, presetIds: readonly string[], revokedAt: string | null = null): void => {
      database.prepare("INSERT INTO remote_worker_project_grants(worker_id,project_id,local_project_id,preset_ids_json,revoked_at) VALUES(?,?,?,?,?)")
        .run(workerId, identity, registrationId, JSON.stringify(presetIds), revokedAt);
    },
    request: (row: { id: string; identity: string; workerId: string; requestedBy: string; at: string; phase?: string; key?: string; commitSha?: string }): void => {
      database.prepare(`INSERT INTO remote_verification_requests(id,${identityColumn()},worker_id,requested_by,commit_sha,preset_id,idempotency_key,phase,created_at,updated_at)
        VALUES(?,?,?,?,?,'node:test',?,?,?,?)`)
        .run(row.id, row.identity, row.workerId, row.requestedBy, row.commitSha ?? "c".repeat(40), row.key ?? `key-${row.id}`, row.phase ?? "pending", row.at, row.at);
    },
    attempt: (row: { id: string; requestId: string; workerId: string; phase: string; at: string; version?: number }): void => {
      database.prepare(`INSERT INTO remote_verification_attempts(id,request_id,worker_id,sequence,phase,version,accepted_at,last_reported_at,finished_at) VALUES(?,?,?,1,?,?,?,?,?)`)
        .run(row.id, row.requestId, row.workerId, row.phase, row.version ?? 1, row.at, row.at, ["succeeded", "failed", "cancelled"].includes(row.phase) ? row.at : null);
    },
  };
}
