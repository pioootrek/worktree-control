import type Database from "better-sqlite3";
import type { RemoteConnectionStore, RemoteRequestSearch, WorkerReceipt, WorkerReceiptSummary, WorkerRecoveryJournal } from "@/server/modules/remote-verification";
import { remoteAssignmentSchema, type RemoteWorkerReport } from "@/shared/contracts/remote-verification";

function payload<T>(row: unknown): T | null {
  return row ? JSON.parse((row as { payload_json: string }).payload_json) as T : null;
}
const CONTACT_WRITE_MS = 10_000;
const MAX_RECEIPTS = 1000;
/**
 * A receipt keeps a delivery from running twice, and proves a cleanup. Neither
 * is needed once the broker has acknowledged the end: it delivers only attempts
 * without a report, and a restored broker database advances the generation. A
 * null cleanup needs the proof that nothing ran. An audited recovery stays,
 * because it keeps the retained paths excluded.
 */
const REMOVABLE_RECEIPT = `json_extract(payload_json, '$.reports[#-1].phase') IN ('succeeded','failed','cancelled')
  AND json_extract(payload_json, '$.acknowledgedSequence')=json_array_length(payload_json, '$.reports')
  AND json_type(payload_json, '$.recovery.audit') IS NULL
  AND (json_extract(payload_json, '$.reports[#-1].execution.cleanup') IN ('confirmed','not_required')
    OR json_extract(payload_json, '$.reports[#-1].execution.cleanup') IS NULL AND json_type(payload_json, '$.recovery') IS NULL
      AND NOT EXISTS (SELECT 1 FROM json_each(payload_json, '$.reports') WHERE json_extract(value, '$.phase') IN ('running','succeeded')))`;
/** How many successes a search for successful requests examines one by one before it reads the project's history instead. */
const MAX_SUCCESSES = 200;
const SUCCEEDED = `r.phase='completed' AND EXISTS (SELECT 1 FROM remote_verification_attempts a JOIN remote_workers w ON w.id=a.worker_id
  WHERE a.id=(SELECT id FROM remote_verification_attempts WHERE request_id=r.id ORDER BY sequence DESC LIMIT 1)
    AND a.phase='succeeded' AND a.worker_generation=w.generation AND w.status='active')`;
const BEFORE = "(r.created_at,r.id)<(@at,@id)";
/** A project's own requests, and those of one old remote identity. */
const SOURCES = { project: "r.project_id=@source AND r.identity_project_id IS NULL", identity: "r.project_id IS NULL AND r.identity_project_id=@source" } as const;
const requestPage = (from: string, conditions: string[]) => `SELECT r.id,r.created_at FROM ${from} WHERE ${conditions.join(" AND ")} ORDER BY r.created_at DESC,r.id DESC LIMIT @limit`;
const matching = ({ requestedBy, workerId, succeeded }: RemoteRequestSearch) =>
  [...(workerId === undefined ? [] : ["r.worker_id=@workerId"]), ...(requestedBy === undefined ? [] : ["r.requested_by=@requestedBy"]), ...(succeeded ? [SUCCEEDED] : [])];

/**
 * One source's requests by time. The index is named: without statistics SQLite
 * may prefer the submitter's unique key and sort that principal's requests of
 * every project.
 */
export function requestHistorySql(search: RemoteRequestSearch, source: keyof typeof SOURCES, continued: boolean): string {
  const index = `remote_verification_requests_history${search.workerId === undefined ? "" : "_worker"}${search.requestedBy === undefined ? "" : "_submitter"}`;
  return requestPage(`remote_verification_requests r INDEXED BY ${index}`, [SOURCES[source], ...matching(search), ...(continued ? [BEFORE] : [])]);
}
/** Those of the given requests that belong to the search. */
export function requestSelectionSql(search: RemoteRequestSearch, continued: boolean): string {
  return requestPage("json_each(@ids) c CROSS JOIN remote_verification_requests r ON r.id=c.value", [
    "(r.project_id=@projectId OR r.identity_project_id IN (SELECT id FROM remote_project_identities WHERE parent_project_id=@projectId))",
    ...matching(search), ...(continued ? [BEFORE] : [])]);
}
/** Successes of current registrations, of one worker or of all; never those of an earlier generation. */
export function successesSql({ workerId }: RemoteRequestSearch): string {
  return `SELECT a.request_id FROM remote_workers w CROSS JOIN remote_verification_attempts a INDEXED BY remote_verification_attempts_succeeded
    WHERE ${workerId === undefined ? "" : "w.id=@workerId AND "}w.status='active' AND a.worker_id=w.id AND a.worker_generation=w.generation AND a.phase='succeeded' LIMIT @limit`;
}
/** Borrows the singleton owner's SQLite connection. */
export class RemoteConnectionQueries implements RemoteConnectionStore {
  private readonly pendingCursors = new Map<string, [string, string]>();
  private readonly cancellationCursors = new Map<string, [string, string]>();
  constructor(private readonly database: Database.Database) {}
  atomic<T>(operation: () => T): T { return this.database.transaction(operation).immediate(); }
  contact(workerId: string, at: string): void {
    // A worker polls every second and each write advances the security fence, so
    // only a time older than 10 seconds is replaced, or one a clock that moved
    // back left in the future.
    this.database.prepare("UPDATE remote_workers SET last_contact_at=@at WHERE id=@workerId AND (last_contact_at IS NULL OR last_contact_at<@before OR last_contact_at>@at)")
      .run({ workerId, at, before: new Date(Date.parse(at) - CONTACT_WRITE_MS).toISOString() });
  }
  pendingRequests(workerId: string): string[] {
    // Seek through bounded pages even when every candidate is no longer authorized.
    // Bound each indexed phase scan before filtering worker/attempt eligibility;
    // historical assigned/uncertain work must not cause an unbounded scan either.
    const page = (after: [string, string]) => this.database.prepare(`SELECT id,created_at,worker_id,
      (phase='pending' OR EXISTS (SELECT 1 FROM remote_verification_attempts a
        WHERE a.request_id=r.id AND a.phase='assigned')) deliverable
      FROM (
        SELECT * FROM (SELECT id,created_at,worker_id,phase FROM remote_verification_requests
          WHERE phase='pending' AND (created_at,id)>(?,?) ORDER BY created_at,id LIMIT 100)
        UNION ALL
        SELECT * FROM (SELECT id,created_at,worker_id,phase FROM remote_verification_requests
          WHERE phase='assigned' AND (created_at,id)>(?,?) ORDER BY created_at,id LIMIT 100)
      ) r ORDER BY created_at,id LIMIT 100`).all(...after, ...after) as Array<{
        id: string; created_at: string; worker_id: string; deliverable: number;
      }>;
    const cursor = this.pendingCursors.get(workerId);
    let rows = page(cursor ?? ["", ""]);
    if (!rows.length && cursor) rows = page(["", ""]);
    const last = rows.at(-1);
    if (last) this.pendingCursors.set(workerId, [last.created_at, last.id]);
    else this.pendingCursors.delete(workerId);
    return rows.filter(row => row.worker_id === workerId && row.deliverable).map(row => row.id);
  }
  projectRequests(search: RemoteRequestSearch, cursor: string | null, limit: number): string[] | null {
    type Row = { id: string; created_at: string };
    const read = (sql: string, values: object) => this.database.prepare(sql).all({ ...search, limit, ...values }) as Row[];
    const selected = (ids: string[], anchor?: Row) => read(requestSelectionSql(search, anchor !== undefined), { ids: JSON.stringify(ids), at: anchor?.created_at, id: anchor?.id });
    const anchor = cursor === null ? undefined : selected([cursor]).at(0);
    if (cursor !== null && !anchor) return null;
    if (search.succeeded) {
      // Rare successes behind any number of failures: start from them. When there are many, the history meets a page of them soon.
      const successes = this.database.prepare(successesSql(search)).pluck().all({ ...search, limit: MAX_SUCCESSES + 1 }) as string[];
      if (successes.length <= MAX_SUCCESSES) return selected([...new Set(successes)], anchor).map(row => row.id);
    }
    const identities = this.database.prepare("SELECT id FROM remote_project_identities WHERE parent_project_id=? ORDER BY id").pluck().all(search.projectId) as string[];
    const history = (kind: keyof typeof SOURCES, source: string) => read(requestHistorySql(search, kind, anchor !== undefined), { source, at: anchor?.created_at, id: anchor?.id });
    // At most a page of each source is read; new requests never name an identity, so their number does not grow.
    return [...history("project", search.projectId), ...identities.flatMap(id => history("identity", id))]
      .sort((left, right) => left.created_at === right.created_at ? left.id < right.id ? 1 : -1 : left.created_at < right.created_at ? 1 : -1)
      .slice(0, limit).map(row => row.id);
  }
  cancellationAttempts(workerId: string, limit = 100): string[] {
    if (!Number.isInteger(limit) || limit < 1 || limit > 100) throw new RangeError("invalid_cancellation_page_limit");
    // Nonterminal attempts (including uncertain ones) retain assigned requests.
    // Page the existing queue index before filtering, so neither old cancellations
    // nor other workers' work can force an unbounded scan or starve later delivery.
    const page = (after: [string, string]) => this.database.prepare(`SELECT
      r.id,r.created_at,a.id attempt_id,a.worker_id,a.phase,c.request_id cancellation
      FROM (SELECT id,created_at FROM remote_verification_requests
        WHERE phase='assigned' AND (created_at,id)>(?,?)
        ORDER BY created_at,id LIMIT ?) r
      LEFT JOIN remote_verification_attempts a ON a.id=(
        SELECT id FROM remote_verification_attempts WHERE request_id=r.id
        ORDER BY sequence DESC LIMIT 1)
      LEFT JOIN remote_verification_cancellations c ON c.request_id=r.id
      ORDER BY r.created_at,r.id`).all(...after, limit) as Array<{
        id: string; created_at: string; attempt_id: string | null; worker_id: string | null;
        phase: string | null; cancellation: string | null;
      }>;
    const cursor = this.cancellationCursors.get(workerId);
    let rows = page(cursor ?? ["", ""]);
    if (!rows.length && cursor) rows = page(["", ""]);
    const last = rows.at(-1);
    if (last) this.cancellationCursors.set(workerId, [last.created_at, last.id]);
    else this.cancellationCursors.delete(workerId);
    return rows.flatMap(row => row.attempt_id && row.worker_id === workerId && row.cancellation
      && !["succeeded", "failed", "cancelled"].includes(row.phase ?? "") ? [row.attempt_id] : []);
  }
  requestCancellation(requestId: string, at: string): void {
    this.atomic(() => {
      this.database.prepare("INSERT OR IGNORE INTO remote_verification_cancellations VALUES (?,?)").run(requestId, at);
      this.database.prepare("UPDATE remote_verification_requests SET phase='cancelled',updated_at=? WHERE id=? AND phase='pending'").run(at, requestId);
    });
  }
  cancellationRequested(requestId: string): boolean {
    return !!this.database.prepare("SELECT 1 FROM remote_verification_cancellations WHERE request_id=?").get(requestId);
  }
  report(attemptId: string, sequence: number): RemoteWorkerReport | null {
    return payload(this.database.prepare("SELECT payload_json FROM remote_verification_reports WHERE attempt_id=? AND sequence=?").get(attemptId, sequence));
  }
  latestReport(attemptId: string): RemoteWorkerReport | null {
    return payload(this.database.prepare("SELECT payload_json FROM remote_verification_reports WHERE attempt_id=? ORDER BY sequence DESC LIMIT 1").get(attemptId));
  }
  saveReport(report: RemoteWorkerReport): void {
    this.database.prepare("INSERT INTO remote_verification_reports VALUES (?,?,?)").run(report.attemptId, report.sequence, JSON.stringify(report));
  }
  accept(receipt: WorkerReceipt, removed: (attemptId: string) => void = () => undefined): WorkerReceipt {
    let oldest: string | undefined;
    const accepted = this.atomic(() => {
      const existing = payload<WorkerReceipt>(this.database.prepare("SELECT payload_json FROM remote_worker_receipts WHERE attempt_id=?").get(receipt.assignment.attemptId));
      if (existing) return existing;
      if ((this.database.prepare("SELECT count(*) n FROM remote_worker_receipts").get() as { n: number }).n >= MAX_RECEIPTS) {
        // Rows are read in the order they were stored, and only up to the first match.
        oldest = this.database.prepare(`SELECT attempt_id FROM remote_worker_receipts WHERE ${REMOVABLE_RECEIPT} ORDER BY rowid LIMIT 1`).pluck().get() as string | undefined;
        if (oldest === undefined) throw new Error("worker_receipt_capacity_exhausted");
        this.database.prepare("DELETE FROM remote_worker_receipts WHERE attempt_id=?").run(oldest);
      }
      this.database.prepare("INSERT INTO remote_worker_receipts VALUES (?,?)").run(receipt.assignment.attemptId, JSON.stringify(receipt));
      return receipt;
    });
    if (oldest !== undefined) removed(oldest);
    return accepted;
  }
  receipt(attemptId: string): WorkerReceipt | null {
    return payload(this.database.prepare("SELECT payload_json FROM remote_worker_receipts WHERE attempt_id=?").get(attemptId));
  }
  receipts(): WorkerReceiptSummary[] {
    // Project in SQL: .all() must never materialize historical report/log bodies.
    const rows = this.database.prepare(`SELECT
      substr(json_extract(payload_json, '$.recovery'),1,32769) recovery_json,
      substr(json_extract(payload_json, '$.assignment'),1,4097) assignment_json,
      json_extract(payload_json, '$.localRunId') localRunId,
      json_type(payload_json, '$.mayHaveStarted') mayHaveStarted,
      json_extract(payload_json, '$.cancellationRequested') cancellationRequested,
      json_extract(payload_json, '$.acknowledgedSequence') acknowledgedSequence,
      json_array_length(payload_json, '$.reports') reportCount,
      json_extract(payload_json, '$.reports[#-1].phase') lastPhase,
      json_extract(payload_json, '$.reports[#-1].execution.cleanup') cleanup
      FROM remote_worker_receipts LIMIT ${MAX_RECEIPTS + 1}`).all() as Array<Omit<WorkerReceiptSummary, "assignment" | "cancellationRequested" | "mayHaveStarted"> & { assignment_json: string; recovery_json: string | null; mayHaveStarted: string | null; cancellationRequested: number }>;
    if (rows.length > MAX_RECEIPTS) throw new Error("worker_receipt_capacity_exhausted");
    try {
      return rows.map(({ assignment_json, recovery_json, mayHaveStarted, cancellationRequested, ...row }) => {
        if (assignment_json?.length > 4096 || recovery_json && recovery_json.length > 32768
          || typeof row.localRunId !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(row.localRunId)
          || !Number.isInteger(row.reportCount) || row.reportCount < 0 || row.reportCount > 8
          || !Number.isInteger(row.acknowledgedSequence) || row.acknowledgedSequence < 0 || row.acknowledgedSequence > row.reportCount
          || ![0, 1].includes(cancellationRequested) || ![null, "true", "false"].includes(mayHaveStarted)
          || row.lastPhase !== null && !["preparing", "running", "succeeded", "failed", "cancelled", "uncertain"].includes(row.lastPhase)
          || row.reportCount === 0 && row.lastPhase !== null || row.reportCount > 0 && row.lastPhase === null
          || row.cleanup !== null && (typeof row.cleanup !== "string" || row.cleanup.length > 64)) throw new Error("metadata_invalid");
        return { ...row, ...(recovery_json ? { recovery: JSON.parse(recovery_json) } : {}), ...(mayHaveStarted === null ? {} : { mayHaveStarted: mayHaveStarted === "true" }),
          assignment: remoteAssignmentSchema.parse(JSON.parse(assignment_json)), cancellationRequested: cancellationRequested === 1 };
      });
    } catch { throw new Error("worker_receipt_metadata_invalid"); }
  }
  saveRecovery(attemptId: string, journal: WorkerRecoveryJournal): void {
    this.atomic(() => {
      const receipt = this.receipt(attemptId);
      if (!receipt) throw new Error("worker_receipt_missing");
      if (receipt.recovery && (JSON.stringify(receipt.recovery.provenance) !== JSON.stringify(journal.provenance)
        || receipt.recovery.audit && JSON.stringify(receipt.recovery.audit) !== JSON.stringify(journal.audit))) throw new Error("recovery_journal_conflict");
      // One statement: a journal and the marker that a process may have started are never apart.
      this.database.prepare("UPDATE remote_worker_receipts SET payload_json=json_set(payload_json, '$.recovery', json(?), '$.mayHaveStarted', json('true')) WHERE attempt_id=?")
        .run(JSON.stringify(journal), attemptId);
    });
  }
  saveReceipt(receipt: WorkerReceipt): void {
    // A callback holding an older receipt must erase neither the recovery journal nor the marker written with it.
    this.database.prepare(`UPDATE remote_worker_receipts SET payload_json=CASE
      WHEN json_type(payload_json, '$.recovery') IS NOT NULL
      THEN json_set(?, '$.recovery', json_extract(payload_json, '$.recovery'), '$.mayHaveStarted', json('true')) ELSE ? END
      WHERE attempt_id=?`).run(JSON.stringify(receipt), JSON.stringify(receipt), receipt.assignment.attemptId);
  }
}
