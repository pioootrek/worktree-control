import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { PROJECT_CREATION_MAPPING_VERSION, PROJECT_CREATION_PARENT_REGISTRATION_LIMIT } from "./project-creation-queries";

/**
 * The storage side of the changes of parent (D3-3a, `registration.move` and
 * `registration.detach`), exposed by the store as a structural port on its
 * owned core connection. It opens no connection, runs no authorization,
 * imports no operations code and keeps no idempotency record. A move sets a
 * registration's parent to another active project and gives it the next
 * mapping version from the clock; a detach removes the registration through
 * the store's existing removal. Neither writes a grant, a role binding, a
 * project revision or a mapping journal row, and neither changes the
 * registration's ID, incarnation, launch settings or Vault.
 *
 * Every refusal is one of {@link RegistrationTransitionRefusal}. The operation
 * calls the synchronous preflight before its commit point; each write repeats
 * the same check inside its own immediate transaction and throws
 * {@link RegistrationTransitionConflict} with the same code, writing nothing.
 * Call within an admitted core phase.
 *
 * It reads the step-51 mapping columns, so construction passes the schema gate
 * at that step, through the creation writer's pinned constant (the step module
 * itself is confined by the entry-point guard).
 */
export const REGISTRATION_TRANSITION_MAPPING_VERSION = PROJECT_CREATION_MAPPING_VERSION;
/** As the creation writer's bound and `PROJECT_DIRECTORY_LIMIT`: the destination's registration listing refuses more. */
export const REGISTRATION_TRANSITION_PARENT_REGISTRATION_LIMIT = PROJECT_CREATION_PARENT_REGISTRATION_LIMIT;
/** As `MAPPING_CLOCK_MAX`: the clock never issues a value past it. */
export const REGISTRATION_TRANSITION_CLOCK_MAX = Number.MAX_SAFE_INTEGER;

/**
 * The fixed refusals of a move (destination given) and a detach (no destination).
 * - `registration_not_found`: no registration has the ID.
 * - `registration_unstamped`: the registration predates step 51 and the
 *   quarantine has not stamped it; it has no mapping version to compare.
 * - `mapping_version_conflict`: the stored mapping version is not the expected one.
 * - `same_project`: the destination is the registration's current parent.
 * - `project_not_found`, `project_archived`: the destination.
 * - `project_registration_limit`: the destination has
 *   {@link REGISTRATION_TRANSITION_PARENT_REGISTRATION_LIMIT} registrations.
 * - `registration_claimed`: an active claim, read as the project catalog reads
 *   it (unexpired agent claim, provider-bound human claim with a live lease).
 * - `tests_pending`: a queued or running test run of the registration.
 * - `vault_present`: detach only; the registration has a DEV Vault.
 * - `membership_active`, `delegation_active`, `credential_scope_active`,
 *   `worker_grant_active`: move only; an unrevoked (and, where it can expire,
 *   unexpired) legacy runtime authority row names the registration.
 * - `remote_work_pending`: move only; an unfinished remote verification
 *   request or attempt reaches the registration through a worker grant,
 *   revoked or not.
 * - `mapping_clock_exhausted`: move only; the clock cannot issue another value.
 */
export type RegistrationTransitionRefusal =
  | "registration_not_found" | "registration_unstamped" | "mapping_version_conflict"
  | "same_project" | "project_not_found" | "project_archived" | "project_registration_limit"
  | "registration_claimed" | "tests_pending" | "vault_present"
  | "membership_active" | "delegation_active" | "credential_scope_active" | "worker_grant_active" | "remote_work_pending"
  | "mapping_clock_exhausted";

/** Thrown by a write whose check fails inside its transaction; nothing was written. */
export class RegistrationTransitionConflict extends Error {
  constructor(readonly code: RegistrationTransitionRefusal) {
    super(`Registration transition refused: ${code}.`);
    this.name = "RegistrationTransitionConflict";
  }
}

/**
 * The store's existing removal of a registration (`removeProject`), run inside
 * the detach transaction: remote cancellations, its audit row, the runtime
 * link unlink and the cascading delete.
 */
export type RegistrationRemoval = (registrationId: string, actor: string, now: string) => void;

/** As the operations contract's ID grammar and `KNOWLEDGE_PROJECT_ID_GRAMMAR`. */
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const TEXT_LIMIT = 4096;

const fail = (what: string): never => { throw new TypeError(`Expected ${what}.`); };
const id = (value: unknown, what: string): string => typeof value === "string" && ID.test(value) ? value : fail(what);
const instant = (value: unknown): string => {
  if (typeof value !== "string" || !INSTANT.test(value)) return fail("a canonical ISO instant");
  const time = Date.parse(value);
  return Number.isFinite(time) && new Date(time).toISOString() === value ? value : fail("a canonical ISO instant");
};
const version = (value: unknown): number =>
  Number.isSafeInteger(value) && (value as number) >= 1 ? value as number : fail("an observed mapping version");
const actorId = (value: unknown): string =>
  typeof value === "string" && value.length >= 1 && value.length <= TEXT_LIMIT && !value.includes("\0") ? value : fail("an actor principal ID");

const safeCount = (value: unknown): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error("Malformed stored count.");
  return value as number;
};

/**
 * A registration's active claim, read without writing: the predicate of the
 * project catalog (`ProjectCatalogQueries`), which mirrors the expiry the
 * store applies before every claim read. The tests pin the two together.
 */
const ACTIVE_CLAIM = `r.released_at IS NULL
  AND NOT (r.expires_at IS NOT NULL AND r.expires_at <= @now)
  AND NOT (r.provider_bound=1 AND NOT EXISTS (SELECT 1 FROM human_runtime_leases h WHERE h.reservation_id=r.id AND h.expires_at>@now))`;
/** Unfinished remote verification phases: `removeProject` cancels these on removal. */
const OPEN_ATTEMPT = "('assigned','preparing','running','uncertain','cancel_requested')";
const OPEN_REQUEST = "('pending','assigned')";

/** The move-only refusals, each a bounded existence check over `@id` (and `@now`). */
const MOVE_BLOCKERS: ReadonlyArray<readonly [RegistrationTransitionRefusal, string]> = [
  ["membership_active", "SELECT 1 FROM runtime_human_memberships WHERE project_id=@id AND revoked_at IS NULL LIMIT 1"],
  ["delegation_active", "SELECT 1 FROM runtime_delegations WHERE project_id=@id AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at>@now) LIMIT 1"],
  ["credential_scope_active", `SELECT 1 FROM runtime_credential_scopes s JOIN principal_credentials c ON c.id=s.credential_id
    WHERE s.project_id=@id AND c.status='active' AND c.revoked_at IS NULL AND (c.expires_at IS NULL OR c.expires_at>@now) LIMIT 1`],
  ["worker_grant_active", "SELECT 1 FROM remote_worker_project_grants WHERE local_project_id=@id AND revoked_at IS NULL LIMIT 1"],
  ["remote_work_pending", `SELECT 1 FROM remote_worker_project_grants g WHERE g.local_project_id=@id AND (
      EXISTS (SELECT 1 FROM remote_verification_requests q WHERE q.worker_id=g.worker_id AND q.project_id=g.project_id AND q.phase IN ${OPEN_REQUEST})
      OR EXISTS (SELECT 1 FROM remote_verification_attempts a JOIN remote_verification_requests q ON q.id=a.request_id
        WHERE a.worker_id=g.worker_id AND q.project_id=g.project_id AND a.phase IN ${OPEN_ATTEMPT})) LIMIT 1`],
];

interface StoredMapping { readonly parent: string | null; readonly incarnation: number; readonly version: number }

export class RegistrationTransitionQueries {
  constructor(private readonly database: Database.Database, private readonly removeRegistration: RegistrationRemoval) {
    schemaTarget(REGISTRATION_TRANSITION_MAPPING_VERSION);
  }

  /**
   * The first refusal of moving the registration to `destinationProjectId`,
   * or of detaching it when that is null; null when the write would proceed.
   * Writes nothing. `now` decides claim, delegation and credential expiry.
   */
  preflight(registrationId: string, expectedMappingVersion: number, destinationProjectId: string | null, now: string): RegistrationTransitionRefusal | null {
    return this.refusal(id(registrationId, "a registration ID"), version(expectedMappingVersion),
      destinationProjectId === null ? null : id(destinationProjectId, "a destination project ID"), instant(now));
  }

  /**
   * Moves the registration to another active project in one immediate
   * transaction: the check of {@link preflight}, the clock's advance, the
   * parent and mapping version written with a compare-and-set on the old
   * parent and the expected version, a readback, the unlinking of a runtime
   * link held by any other project, and one controller audit row attributed
   * to `actor` at `now`. Returns the new mapping version. The incarnation,
   * launch settings, Vault, project grants and the source project are
   * unchanged. A refusal throws {@link RegistrationTransitionConflict}; any
   * failure rolls back every row, the audit and the clock.
   */
  move(registrationId: string, expectedMappingVersion: number, destinationProjectId: string, actor: string, now: string): number {
    const subject = id(registrationId, "a registration ID"), expected = version(expectedMappingVersion);
    const destination = id(destinationProjectId, "a destination project ID"), by = actorId(actor), at = instant(now);
    return this.database.transaction((): number => {
      const refusal = this.refusal(subject, expected, destination, at);
      if (refusal) throw new RegistrationTransitionConflict(refusal);
      const before = this.mapping(subject)!;
      if (this.database.prepare("UPDATE project_mapping_clock SET value=value+1 WHERE singleton=1 AND value<?")
        .run(REGISTRATION_TRANSITION_CLOCK_MAX).changes !== 1) throw new Error("Mapping clock did not advance.");
      if (this.database.prepare(`UPDATE projects SET parent_project_id=?,mapping_version=(SELECT value FROM project_mapping_clock WHERE singleton=1)
          WHERE id=? AND parent_project_id IS ? AND mapping_version=? AND incarnation=? AND incarnation>0`)
        .run(destination, subject, before.parent, expected, before.incarnation).changes !== 1) throw new Error("Registration mapping compare-and-set failed.");
      const after = this.mapping(subject), clock = this.clock();
      if (!after || after.parent !== destination || after.incarnation !== before.incarnation || after.version !== clock || after.version <= expected) {
        throw new Error("Registration mapping readback failed.");
      }
      // A link is the legacy runtime association of one project; after the move only the destination's can stay current.
      const unlinked = this.database.prepare(`UPDATE knowledge_project_runtime_links SET runtime_project_id=NULL,unlinked_at=?
        WHERE runtime_project_id=? AND knowledge_project_id IS NOT ?`).run(at, subject, destination).changes;
      this.audit("registration.moved", by, at, {
        registrationId: subject, fromProjectId: before.parent, toProjectId: destination,
        previousMappingVersion: expected, mappingVersion: after.version, unlinkedRuntimeLinks: unlinked,
      });
      return after.version;
    }).immediate();
  }

  /**
   * Detaches the registration in one immediate transaction: the check of
   * {@link preflight} without a destination, then the store's existing
   * removal (remote cancellations, its `project.removed` audit attributed to
   * `actor` at `now`, the runtime link unlink and the cascading delete of
   * the registration's own rows), then a readback that the row is gone. The
   * project, its grants, Knowledge content and history are not touched. A
   * refusal throws {@link RegistrationTransitionConflict}; any failure rolls
   * back everything.
   */
  detach(registrationId: string, expectedMappingVersion: number, actor: string, now: string): void {
    const subject = id(registrationId, "a registration ID"), expected = version(expectedMappingVersion), by = actorId(actor), at = instant(now);
    this.database.transaction((): void => {
      const refusal = this.refusal(subject, expected, null, at);
      if (refusal) throw new RegistrationTransitionConflict(refusal);
      this.removeRegistration(subject, by, at);
      if (this.mapping(subject) !== null) throw new Error("Registration removal readback failed.");
    }).immediate();
  }

  private refusal(subject: string, expected: number, destination: string | null, now: string): RegistrationTransitionRefusal | null {
    const stored = this.mapping(subject);
    if (stored === null) return "registration_not_found";
    if (stored.incarnation === 0) return "registration_unstamped";
    if (stored.version !== expected) return "mapping_version_conflict";
    if (destination !== null) {
      if (destination === stored.parent) return "same_project";
      const status = (this.database.prepare("SELECT status FROM knowledge_projects WHERE id=?").get(destination) as { status: unknown } | undefined)?.status;
      if (status === undefined) return "project_not_found";
      if (status === "archived") return "project_archived";
      if (status !== "active") throw new Error("Malformed stored project status.");
      if (this.bounded("SELECT 1 FROM projects WHERE parent_project_id=?", [destination], REGISTRATION_TRANSITION_PARENT_REGISTRATION_LIMIT)
        >= REGISTRATION_TRANSITION_PARENT_REGISTRATION_LIMIT) return "project_registration_limit";
    }
    const parameters = { id: subject, now };
    if (this.database.prepare(`SELECT 1 FROM reservations r WHERE r.project_id=@id AND ${ACTIVE_CLAIM} LIMIT 1`).get(parameters)) return "registration_claimed";
    if (this.database.prepare("SELECT 1 FROM test_runs WHERE project_id=? AND phase IN ('queued','running') LIMIT 1").get(subject)) return "tests_pending";
    if (destination === null) {
      return this.database.prepare("SELECT 1 FROM dev_environment_vaults WHERE project_id=?").get(subject) ? "vault_present" : null;
    }
    for (const [code, source] of MOVE_BLOCKERS) {
      if (this.database.prepare(source).get(source.includes("@now") ? parameters : { id: subject })) return code;
    }
    return this.clock() >= REGISTRATION_TRANSITION_CLOCK_MAX ? "mapping_clock_exhausted" : null;
  }

  /** The registration's parent and stamps, or null when no registration has the ID. */
  private mapping(subject: string): StoredMapping | null {
    const row = this.database.prepare("SELECT parent_project_id AS parent,incarnation,mapping_version AS version FROM projects WHERE id=?").get(subject) as
      { parent: unknown; incarnation: unknown; version: unknown } | undefined;
    if (!row) return null;
    if ((row.parent !== null && typeof row.parent !== "string") || !Number.isSafeInteger(row.incarnation) || !Number.isSafeInteger(row.version)
      || (row.incarnation as number) < 0 || (row.version as number) < (row.incarnation as number)) throw new Error("Malformed stored registration mapping.");
    return { parent: row.parent as string | null, incarnation: row.incarnation as number, version: row.version as number };
  }

  private clock(): number {
    const value = (this.database.prepare("SELECT value FROM project_mapping_clock WHERE singleton=1").get() as { value: unknown } | undefined)?.value;
    if (!Number.isSafeInteger(value) || (value as number) < 0) throw new Error("Malformed project mapping clock.");
    return value as number;
  }

  /** The rows of a fixed statement, counted up to `limit`: a bounded read. */
  private bounded(source: string, parameters: unknown[], limit: number): number {
    return safeCount((this.database.prepare(`SELECT count(*) AS n FROM (${source} LIMIT ?)`).get(...parameters, limit) as { n: unknown }).n);
  }

  /** One controller audit row: IDs and versions only. */
  private audit(eventType: string, actor: string, at: string, details: Record<string, unknown>): void {
    this.database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES(?,?,?,?)")
      .run(eventType, actor, JSON.stringify(details), at);
  }
}
