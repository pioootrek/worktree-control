import type {
  RemoteVerificationAttempt,
  RemoteVerificationRequest,
  RemoteVerificationRequestPhase,
  RemoteVerificationStore,
  RemoteWorkerRegistration,
} from "@/server/modules/remote-verification";
import type Database from "better-sqlite3";

type RemoteWorkerProject = ReturnType<RemoteVerificationStore["listRemoteWorkerProjects"]>[number];
type WorkerRow = {
  id: string;
  name: string;
  status: RemoteWorkerRegistration["status"];
  account_id: string | null;
  generation: number;
  registered_at: string | null;
  registered_by: string | null;
  last_contact_at: string | null;
};
type RequestRow = {
  id: string;
  project_id: string | null;
  worker_id: string;
  requested_by: string;
  commit_sha: string;
  preset_id: string;
  phase: RemoteVerificationRequest["phase"];
  created_at: string;
  updated_at: string;
};
type AttemptRow = {
  id: string;
  request_id: string;
  worker_id: string;
  worker_generation: number | null;
  sequence: number;
  phase: RemoteVerificationAttempt["phase"];
  version: number;
  local_run_id: string | null;
  executed_commit_sha: string | null;
  failure_kind: RemoteVerificationAttempt["failureKind"];
  error_code: string | null;
  accepted_at: string;
  last_reported_at: string;
  finished_at: string | null;
};

function mapAttempt(row: AttemptRow): RemoteVerificationAttempt {
  return {
    id: row.id,
    requestId: row.request_id,
    workerId: row.worker_id,
    workerGeneration: row.worker_generation,
    sequence: row.sequence,
    phase: row.phase,
    version: row.version,
    localRunId: row.local_run_id,
    executedCommitSha: row.executed_commit_sha,
    failureKind: row.failure_kind,
    errorCode: row.error_code,
    acceptedAt: row.accepted_at,
    lastReportedAt: row.last_reported_at,
    finishedAt: row.finished_at,
  };
}

/** Borrows the controller's owner connection and never opens or closes a database. */
export class RemoteVerificationQueries implements RemoteVerificationStore {
  constructor(private readonly database: Database.Database) {}

  getRemoteWorker(id: string): RemoteWorkerRegistration | null {
    const row = this.database.prepare(`SELECT id, name, status, account_id, generation, registered_at, registered_by, last_contact_at
      FROM remote_workers WHERE id = ?`).get(id) as WorkerRow | undefined;
    return row ? {
      id: row.id,
      name: row.name,
      // The stored status of an old release says nothing about a registration it never had.
      status: row.generation === 0 ? "revoked" : row.status,
      accountId: row.account_id,
      generation: row.generation,
      registeredAt: row.registered_at,
      registeredBy: row.registered_by,
      lastContactAt: row.last_contact_at,
    } : null;
  }

  countRemoteWorkers(): number {
    return this.database.prepare(`SELECT count(*) FROM remote_workers w WHERE status = 'active' AND generation > 0
      AND EXISTS (SELECT 1 FROM remote_worker_projects p WHERE p.worker_id = w.id)`).pluck().get() as number;
  }

  listRemoteWorkerProjects(by: { workerId: string } | { projectId: string }): RemoteWorkerProject[] {
    const [column, value] = "workerId" in by ? ["worker_id", by.workerId] : ["project_id", by.projectId];
    const rows = this.database.prepare(`SELECT worker_id, project_id, preset_ids_json FROM remote_worker_projects
      WHERE ${column} = ? ORDER BY worker_id, project_id`).all(value) as Array<{ worker_id: string; project_id: string; preset_ids_json: string }>;
    return rows.map(row => ({ workerId: row.worker_id, projectId: row.project_id, presetIds: JSON.parse(row.preset_ids_json) as string[] }));
  }

  saveRemoteWorkerRegistration(worker: RemoteWorkerRegistration, project: RemoteWorkerProject, actor: string): void {
    if (project.workerId !== worker.id) throw new Error("The project belongs to another worker.");
    if (!Number.isSafeInteger(worker.generation) || worker.generation < 1 || !worker.registeredAt || !worker.registeredBy) throw new Error("A registration needs a generation, a time and an author.");
    this.database.transaction(() => {
      const existing = this.getRemoteWorker(worker.id);
      const replaced = !existing || worker.generation > existing.generation;
      if (existing && !replaced && (worker.generation < existing.generation || worker.accountId !== existing.accountId || (existing.status === "revoked" && worker.status === "active"))) {
        throw new Error("Another executor or a revoked worker needs a new generation.");
      }
      this.database.prepare(`
        INSERT INTO remote_workers(id, principal_id, name, status, last_contact_at, account_id, generation, registered_at, registered_by)
        VALUES (@id, NULL, @name, @status, @lastContactAt, @accountId, @generation, @registeredAt, @registeredBy)
        ON CONFLICT(id) DO UPDATE SET
          principal_id = NULL, name = excluded.name, status = excluded.status, last_contact_at = excluded.last_contact_at,
          account_id = excluded.account_id, generation = excluded.generation, registered_at = excluded.registered_at, registered_by = excluded.registered_by
      `).run(worker);
      // A returning worker serves the project named now, never one it served before it was revoked.
      if (existing?.status === "revoked") this.database.prepare("DELETE FROM remote_worker_projects WHERE worker_id = ? AND project_id <> ?").run(worker.id, project.projectId);
      if (project.presetIds.length === 0) {
        this.database.prepare("DELETE FROM remote_worker_projects WHERE worker_id = ? AND project_id = ?").run(worker.id, project.projectId);
      } else {
        this.database.prepare(`INSERT INTO remote_worker_projects(worker_id, project_id, preset_ids_json) VALUES (?, ?, ?)
          ON CONFLICT(worker_id, project_id) DO UPDATE SET preset_ids_json = excluded.preset_ids_json`)
          .run(worker.id, project.projectId, JSON.stringify(project.presetIds));
      }
      const now = new Date().toISOString();
      const closedAttempts = existing && replaced ? this.closeAttemptsBefore(worker.id, worker.generation, now) : 0;
      this.database.prepare("INSERT INTO controller_audit_events(event_type, actor, details_json, created_at) VALUES ('remote.worker_registered', ?, ?, ?)")
        .run(actor, JSON.stringify({
          workerId: worker.id, name: worker.name, accountId: worker.accountId, generation: worker.generation,
          projectId: project.projectId, presetIds: project.presetIds, closedAttempts,
        }), now);
    }).immediate();
  }

  /**
   * Closes the unfinished attempts of the worker's earlier generations. What
   * their work did stays unknown, so `finished_at` stays empty; a request
   * cancelled before keeps that phase.
   */
  private closeAttemptsBefore(workerId: string, generation: number, now: string): number {
    const earlier = `worker_id = @workerId AND (worker_generation IS NULL OR worker_generation < @generation)
      AND phase IN ('assigned', 'preparing', 'running', 'cancel_requested', 'uncertain')`;
    this.database.prepare(`UPDATE remote_verification_requests SET phase = 'completed', updated_at = @now
      WHERE phase = 'assigned' AND id IN (SELECT request_id FROM remote_verification_attempts WHERE ${earlier})`).run({ workerId, generation, now });
    // An attempt that is uncertain already has nothing left to change.
    return this.database.prepare(`UPDATE remote_verification_attempts SET phase = 'uncertain', version = version + 1, last_reported_at = @now, finished_at = NULL
      WHERE ${earlier} AND phase <> 'uncertain'`).run({ workerId, generation, now }).changes;
  }

  getRemoteVerificationRequest(id: string): RemoteVerificationRequest | null {
    // An old request names a remote identity; the project is the one the explicit upgrade mapped it to, if any.
    const row = this.database.prepare(`SELECT r.id, coalesce(r.project_id, i.parent_project_id) AS project_id, r.worker_id, r.requested_by, r.commit_sha,
        r.preset_id, r.phase, r.created_at, r.updated_at
      FROM remote_verification_requests r LEFT JOIN remote_project_identities i ON i.id = r.identity_project_id WHERE r.id = ?`).get(id) as RequestRow | undefined;
    return row ? {
      id: row.id,
      projectId: row.project_id,
      workerId: row.worker_id,
      requestedBy: row.requested_by,
      commitSha: row.commit_sha,
      presetId: row.preset_id,
      phase: row.phase,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    } : null;
  }

  createRemoteVerificationRequest(request: RemoteVerificationRequest): void {
    if (request.projectId === null) throw new Error("A new request needs a project.");
    this.database.prepare(`
      INSERT INTO remote_verification_requests(id, project_id, worker_id, requested_by, commit_sha, preset_id, phase, created_at, updated_at)
      VALUES (@id, @projectId, @workerId, @requestedBy, @commitSha, @presetId, @phase, @createdAt, @updatedAt)
    `).run(request);
  }

  getRemoteVerificationAttempt(id: string): RemoteVerificationAttempt | null {
    const row = this.database.prepare("SELECT * FROM remote_verification_attempts WHERE id = ?").get(id) as AttemptRow | undefined;
    return row ? mapAttempt(row) : null;
  }

  findRemoteVerificationAttemptForRequest(requestId: string): RemoteVerificationAttempt | null {
    const row = this.database.prepare(`
      SELECT * FROM remote_verification_attempts
      WHERE request_id = ? ORDER BY sequence DESC LIMIT 1
    `).get(requestId) as AttemptRow | undefined;
    return row ? mapAttempt(row) : null;
  }

  createRemoteVerificationAttempt(attempt: RemoteVerificationAttempt): boolean {
    return this.database.transaction(() => {
      const assigned = this.database.prepare(`
        UPDATE remote_verification_requests SET phase = 'assigned', updated_at = @acceptedAt
        WHERE id = @requestId AND worker_id = @workerId AND phase = 'pending'
          AND NOT EXISTS (SELECT 1 FROM remote_verification_attempts WHERE request_id = @requestId)
      `).run({ acceptedAt: attempt.acceptedAt, requestId: attempt.requestId, workerId: attempt.workerId });
      if (assigned.changes === 0) return false;
      this.database.prepare(`
        INSERT INTO remote_verification_attempts(
          id, request_id, worker_id, worker_generation, sequence, phase, version, local_run_id,
          executed_commit_sha, failure_kind, error_code, accepted_at, last_reported_at, finished_at
        ) VALUES (
          @id, @requestId, @workerId, @workerGeneration, @sequence, @phase, @version, @localRunId,
          @executedCommitSha, @failureKind, @errorCode, @acceptedAt, @lastReportedAt, @finishedAt
        )
      `).run(attempt);
      return true;
    }).immediate();
  }

  updateRemoteVerificationAttempt(
    attempt: RemoteVerificationAttempt,
    expectedVersion: number,
    requestPhase: RemoteVerificationRequestPhase,
  ): boolean {
    return this.database.transaction(() => {
      const result = this.database.prepare(`
        UPDATE remote_verification_attempts SET
          phase = ?, version = ?, local_run_id = ?, executed_commit_sha = ?,
          failure_kind = ?, error_code = ?, last_reported_at = ?, finished_at = ?
        WHERE id = ? AND version = ?
      `).run(
        attempt.phase,
        attempt.version,
        attempt.localRunId,
        attempt.executedCommitSha,
        attempt.failureKind,
        attempt.errorCode,
        attempt.lastReportedAt,
        attempt.finishedAt,
        attempt.id,
        expectedVersion,
      );
      if (result.changes === 0) return false;
      this.database.prepare(`
        UPDATE remote_verification_requests SET phase = ?, updated_at = ?
        WHERE id = ? AND phase = 'assigned'
      `).run(requestPhase, attempt.lastReportedAt, attempt.requestId);
      return true;
    }).immediate();
  }

  markRemoteVerificationAttemptsUncertain(observedAt: string): number {
    return this.database.transaction(() => {
      const result = this.database.prepare(`
        UPDATE remote_verification_attempts SET
          phase = 'uncertain', version = version + 1, last_reported_at = ?, finished_at = NULL
        WHERE phase IN ('preparing', 'running') OR (phase = 'assigned' AND worker_generation IS NULL)
      `).run(observedAt);
      if (result.changes > 0) {
        this.database.prepare(`
          UPDATE remote_verification_requests SET phase = 'assigned', updated_at = ?
          WHERE id IN (SELECT request_id FROM remote_verification_attempts WHERE phase = 'uncertain')
            AND phase NOT IN ('completed', 'cancelled')
        `).run(observedAt);
      }
      return result.changes;
    }).immediate();
  }
}
