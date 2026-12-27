import { isClaimId, isClaimInstant, isClaimWorktreePath } from "@/shared/contracts/claims";
import { projectId, registrationId, type ProjectId } from "@/shared/contracts/operations";
import { parseTestRunInput, type TestRunInput } from "@/shared/contracts/test-run-operations";
import { claimInstanceAddress } from "../claim-address";
import { copySession, type CoordinationSessionRef } from "../coordination-binding";
import { OperationError, portFailure } from "../errors";
import { knowledgeRecordAddress, type KnowledgeRecordRefKind } from "../knowledge-record";
import { canonicalJson } from "../release";
import type { ResolvedResource, ResourceRef } from "../requirements";
import { copyRelation, type ResolutionTime, type ResourceResolver } from "../resolver";
import { absorb, isThenable } from "../synchronous";
import type { TestRunResolutionPorts } from "../test-run-ports";
import { parseScheduleAddress } from "../schedule-address";
import type { UserBackupResolutionPorts } from "../user-backup-ports";
import type { RemoteResolutionPorts } from "../remote-ports";

/**
 * The project directory of step 51, read synchronously on the controller's
 * owned connection. Structurally the SQLite `ProjectDirectoryQueries`
 * (`src/server/infrastructure/sqlite/project-directory-queries.ts`): each
 * lookup reads only its own table (`projects` for a registration,
 * `knowledge_projects` for a project, the kind's own Knowledge table for a
 * Knowledge record) and answers `null` when no row has the ID. This adapter
 * opens nothing itself and validates everything it reads.
 */
export interface ProjectDirectoryReader {
  registration(id: string): { readonly id: unknown; readonly projectId: unknown; readonly incarnation: unknown; readonly mappingVersion: unknown } | null;
  project(id: string): { readonly id: unknown; readonly status: unknown } | null;
  projects(): ReadonlyArray<{ readonly id: unknown; readonly status: unknown }>;
  /**
   * The record of this kind with this ID in this project, or `null` when that
   * project has none (another project's record included). Only the identity
   * and the project, never content; a `relation` adds `mappingVersion`, its
   * owning project's revision read in the same lookup, and every other kind
   * omits that key. Optional for readers that serve no Knowledge record;
   * without it every `knowledge_record` is `internal`.
   */
  knowledgeRecord?(projectId: string, kind: KnowledgeRecordRefKind, id: string): {
    readonly projectId: unknown; readonly kind: unknown; readonly id: unknown; readonly mappingVersion?: unknown;
  } | null;
}

/**
 * The registration claim slots of schema step 60 (D3-4a, lead decisions L1 to
 * L3), read synchronously on the controller's owned connection. Structurally
 * the read side of the SQLite claim slot store
 * (`src/server/infrastructure/sqlite/claim-slot-queries.ts`). Both lookups are
 * pure reads that evaluate expiry at `now` (`now < expiresAt` is live) and
 * never collect anything; this adapter opens nothing itself and validates
 * everything it reads.
 *
 * - `readSlot`: the slot of a registration at `now`. The store answers
 *   `null` when the registration does not exist, and a version-0 object
 *   without a claim when it exists but has no slot row yet. The resolver
 *   looks the registration up first, so here either answer reads as the
 *   empty slot at version 0. `version` is the slot's version at `now`: an
 *   instance read at or after its expiry has already moved to the empty
 *   revision above it. `claim` is the live claim, or `null`.
 * - `readClaim`: the live claim with this ID at `now`, of whichever
 *   registration, or `null` (released, expired, superseded or unknown).
 */
export interface ClaimSlotReader {
  readSlot(registrationId: string, now: number): { readonly registrationId: unknown; readonly version: unknown; readonly claim: unknown } | null;
  readClaim(claimId: string, now: number): {
    readonly claimId: unknown; readonly registrationId: unknown; readonly worktreePath: unknown;
    readonly expiresAt: unknown; readonly holder: unknown; readonly version: unknown;
  } | null;
}

/** The claim reader and the clock at which the resolver evaluates expiry (the runtime's own clock). */
export interface ClaimSlotResolution {
  readonly reader: ClaimSlotReader;
  now(): number;
}

/**
 * The version of every `claim` resolution. A claim ID is issued fresh for
 * one acquisition and never reused, its registration never changes, and its
 * holder is fixed for its life; renewal only moves its expiry. Its project
 * mapping follows the registration's parent, which the `slot` and
 * `registration` resolutions of the same operation version. So one constant
 * changes whenever the instance changes (never); once it is released or
 * expired the reference is not found.
 */
export const CLAIM_INSTANCE_VERSION = 1;

/**
 * The version of every `project` resolution. A project resolves to itself:
 * its mapping never changes and it carries no relation, so one constant
 * changes whenever the mapping changes (never). The rule "never reused for the
 * same reference, including after delete and recreate" holds because no
 * production path deletes or recreates a `knowledge_projects` row (a test
 * pins that): an ID, once a project, stays that project. A restore of an older
 * database is the recovery boundary for every version, as for registrations;
 * see the module comment of `ProjectDirectoryQueries`.
 */
export const PROJECT_VERSION = 1;
/**
 * The version of every `knowledge_record` resolution except a `relation`'s.
 * The reference names its project (`knowledgeRecordRef`), and the resolver
 * answers only with that project or not-found, so the mapping of one
 * reference can never change: a record recreated in another project is another
 * reference. No relation is reported. Content revisions, status changes
 * (archive, restore, supersede, approval, task state) and edits never change
 * it, so a write never invalidates its own resolution at release or replay.
 *
 * It relies on no production path deleting a thread, reply, task, memory or
 * attachment and inserting it again under the same ID in the same project
 * (a project record is a project, see {@link PROJECT_VERSION}). A `relation`
 * is the exception: the Hub import gives relations deterministic IDs, deletes
 * the ones its source no longer has, and a later import can insert the same
 * project, kind and ID again. So a relation's version is its owning project's
 * revision instead (see `SqliteResourceResolver`).
 */
export const KNOWLEDGE_RECORD_VERSION = 1;
/** An execution of a schedule never changes its project or owner, so neither does its version. */
export const SCHEDULE_EXECUTION_VERSION = 1;
/** A remote request never changes its project or its submitter, so neither does its version. */
export const REMOTE_REQUEST_VERSION = 1;
/**
 * The most projects `listProjects` returns; a reader answering more is
 * refused (`internal`), never truncated. Equal to the SQLite reader's own
 * bound, which refuses first (a test compares the two).
 */
export const MAX_LISTED_PROJECTS = 1000;

const PROJECT_STATUSES: readonly unknown[] = Object.freeze(["active", "archived"]);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isStamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** A live claim as the claim reader answers it, validated. */
interface StoredClaim { claimId: string; registrationId: string; expiresAt: number; holder: CoordinationSessionRef; version: number }

/** Data value of an own property, never an accessor and never anything inherited. */
function own(source: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** A synchronous reader answer; a throw or a thenable (absorbed) is `internal`/`reason`. */
function read<T>(lookup: () => T, reason: string): T {
  let answer: T;
  try { answer = lookup(); } catch (error) { throw portFailure(error, reason); }
  if (isThenable(answer)) { absorb(answer); throw new OperationError("internal", "resolver_not_synchronous"); }
  return answer;
}

/** Whether a stored registration ID is one the contract can carry; `projects.id` has no grammar constraint in the schema. */
function isRegistrationId(value: string): boolean {
  try { registrationId(value); return true; } catch { return false; }
}

/** A contract project ID read from storage; one the contract cannot carry is `internal`/`reason`. */
function storedProjectId(value: unknown, reason: string): ProjectId {
  try { return projectId(value); } catch { throw new OperationError("internal", reason); }
}

/**
 * `ResourceResolver` over the SQLite project directory, for the kinds
 * `project`, `registration` and `knowledge_record`, and with a claim reader
 * (`ClaimSlotResolution`, D3-4a) also `project_claim` and `claim`. With test
 * ports, runs (including retained summaries) follow their registration's
 * mapping, while an intent requires its original mapping version. With the
 * user backup ports (D3-10), a `schedule` resolves to a schedule at its
 * version, to one of its executions, or to the vacant place of a new schedule
 * in an existing project. With the remote ports (D3-12), a `remote_request`
 * resolves with its submitter, and a `worker_attempt` with its executor at the
 * generation of its worker, which advances whenever the executor changes;
 * both are parentless when an old release never mapped their project. Every
 * other kind, and both claim kinds without a claim reader, throws
 * `internal`/`resource_kind_unsupported`: it fails closed and never answers
 * `not_found`, so an operation that names such a kind cannot be mistaken for
 * one on a missing resource (the other kinds arrive with slice 4).
 *
 * - `registration`: the `projects` row. Its project is its parent
 *   (`parent_project_id`); `null` is a parentless registration, a resolved
 *   fact. Its version is the row's `mapping_version`: the mapping clock issues
 *   it on creation and on every parent change, always above every value it
 *   issued before, so a reparent (back to an earlier parent too) and a delete
 *   and recreate under the same ID each give a version never seen for that ID.
 *   It carries no relation, so nothing else can change it. A row not stamped
 *   yet (incarnation or mapping version 0) is `internal`, never version 0.
 * - `project`: the `knowledge_projects` row resolves to itself with
 *   {@link PROJECT_VERSION}. Archived projects resolve as well: archiving
 *   changes neither the project's identity nor its mapping, and the
 *   operations on an archived project (reading it, restoring it) must be able
 *   to name it. Whether an operation accepts an archived project is that
 *   operation's state rule, not a resolution.
 * - `project_claim` (D3-4a, L1 and L3): the claim slot of the registration
 *   whose ID is the reference ID. It resolves exactly when the registration
 *   resolves, to the registration's parent as the `registration` branch does
 *   (`null` for a parentless one, visible to full authority only), with a
 *   `claim` relation whose holder is the live claim's full session reference,
 *   or `null` for an empty or elapsed slot. Its version is the slot's version
 *   at the clock of this lookup (0 without a slot row). A live claim must be
 *   of that registration, carry the slot's version and be unexpired at that
 *   clock; anything else the reader answers (a slot of another registration,
 *   a negative or non-integer version, a malformed holder) is `internal`,
 *   never an empty slot.
 * - `claim` (D3-4a, L1 and amendment 1): the ID is the canonical encoding of
 *   `claimInstanceRef` (registration, claim ID); any other ID is
 *   `internal`/`invalid_resource_reference`. It resolves only while that
 *   exact claim is live at the clock of this lookup and belongs to that
 *   registration, and the registration resolves: to the registration's
 *   parent, with {@link CLAIM_INSTANCE_VERSION} and a `claim` relation naming
 *   its holder. A released, expired, superseded or unknown claim, and a claim
 *   of another registration (a sibling under the same parent included), is
 *   `null`. A malformed answer is `internal`.
 *
 *   Each claim lookup evaluates expiry at the runner's phase time (`at`,
 *   D3-5): the one sample the phase's decision, handler (`scope.now`) and the
 *   store's compare-and-set share, so a claim is live or elapsed for all of
 *   them alike, at the exact expiry boundary too. Only a lookup without a
 *   phase time (no runner phase) reads the resolution's own clock, once,
 *   after the registration resolved. Either time outside the claim time
 *   domain (0 to `CLAIM_INSTANT_MAX_MS`) is `internal`/`invalid_claim_clock`.
 * - `knowledge_record`: the ID is the canonical encoding of `knowledgeRecordRef`
 *   (project, kind, record ID); any other ID is `internal`/
 *   `invalid_resource_reference`. The record is looked up in its kind's own
 *   table and only in the named project: another project's record, another
 *   kind's record with the same ID, and a missing one are all `null`. The
 *   resolver has no caller, so that holds for full authority too. A `project`
 *   record (a project's own history) exists only when its record ID equals its
 *   project and the project exists. Archived records and records of archived
 *   projects resolve. The resolution is the named project with
 *   {@link KNOWLEDGE_RECORD_VERSION}, except for a `relation`: its version is
 *   the owning project's `revision`, read with the relation in one lookup.
 *   Every Hub import publication, the only production path that deletes a
 *   relation and can insert one again under the same deterministic ID,
 *   advances that revision in its own transaction, so a recreated relation
 *   never repeats a version it had before. The revision also advances on
 *   project writes that leave the relation alone (archive, restore, runtime
 *   links); the version is conservative there, and only `knowledge.history`
 *   names a relation. Content edits and approvals of other records never
 *   change it. A relation's stored version must be a positive safe integer,
 *   and any other kind's answer must carry none. A reader without
 *   `knowledgeRecord`, a reader fault and a stored answer that does not
 *   repeat the request exactly are `internal`.
 *
 * The versions are unique within one linear history of the database. A
 * restore rewinds the mapping clock; the quarantine (`auth fence resume`) is
 * the recovery boundary, and a store that retains versions across requests
 * must be emptied or invalidated by it.
 */
export class SqliteResourceResolver implements ResourceResolver {
  readonly #reader: ProjectDirectoryReader;
  readonly #claims: ClaimSlotResolution | undefined;
  readonly #tests: TestRunResolutionPorts | null | undefined;
  readonly #schedules: UserBackupResolutionPorts | null | undefined;
  readonly #remote: RemoteResolutionPorts | undefined;

  constructor(reader: ProjectDirectoryReader, claims?: ClaimSlotResolution, tests?: TestRunResolutionPorts | null, schedules?: UserBackupResolutionPorts | null,
    remote?: RemoteResolutionPorts) {
    if (typeof reader?.registration !== "function" || typeof reader.project !== "function" || typeof reader.projects !== "function") {
      throw new TypeError("Invalid project directory reader.");
    }
    if (claims !== undefined && (typeof claims?.reader?.readSlot !== "function" || typeof claims.reader.readClaim !== "function" || typeof claims.now !== "function")) {
      throw new TypeError("Invalid claim slot reader.");
    }
    this.#reader = reader;
    this.#claims = claims;
    this.#tests = tests;
    this.#schedules = schedules;
    this.#remote = remote;
  }

  resolve(ref: ResourceRef, at?: ResolutionTime): ResolvedResource | null {
    if (typeof ref !== "object" || ref === null) throw new OperationError("internal", "invalid_resource_reference");
    const kind = own(ref, "kind"), id = own(ref, "id");
    if (!isText(id)) throw new OperationError("internal", "invalid_resource_reference");
    switch (kind) {
      case "registration": return this.#registration(id);
      case "project": return this.#project(id);
      case "knowledge_record": return this.#knowledgeRecord(id);
      case "project_claim": return this.#claimSlot(id, at);
      case "claim": return this.#claimInstance(id, at);
      case "test_run": return this.#run(this.#testReader(), id);
      case "test_intent": return this.#intent(this.#testReader(), id, at);
      case "schedule": return this.#schedule(id);
      case "remote_request": return this.#remoteRequest(id);
      case "worker_attempt": return this.#workerAttempt(id);
      default: throw new OperationError("internal", "resource_kind_unsupported");
    }
  }

  #testReader(): TestRunResolutionPorts {
    // Omitted on standalone resolvers. A partial composition explicitly mounts the operations without a queue.
    if (this.#tests === undefined) throw new OperationError("internal", "resource_kind_unsupported");
    if (this.#tests === null) throw new OperationError("unavailable", "test_runs_unavailable");
    return this.#tests;
  }

  #schedule(id: string): ResolvedResource | null {
    const schedules = this.#schedules;
    if (schedules === undefined) throw new OperationError("internal", "resource_kind_unsupported");
    if (schedules === null) throw new OperationError("unavailable", "user_backups_unavailable");
    const address = parseScheduleAddress(id);
    if (!address) throw new OperationError("internal", "invalid_resource_reference");
    if (address.kind === "vacant") {
      const project = this.#project(address.id);
      return project && Object.freeze({ ref: Object.freeze({ kind: "schedule" as const, id }), projectId: project.projectId, version: project.version,
        relation: Object.freeze({ kind: "schedule" as const, owner: null }) });
    }
    const row: unknown = read(() => address.kind === "schedule" ? schedules.resolveSchedule(address.id) : schedules.resolveExecution(address.id), "schedule_read_failed");
    if (row === null) return null;
    const invalid = () => new OperationError("internal", "invalid_stored_schedule");
    if (typeof row !== "object") throw invalid();
    const relation = copyRelation({ kind: "schedule", owner: own(row, "owner") }), project = own(row, "projectId");
    // An execution keeps the project and the owner it was accepted with.
    const version = address.kind === "schedule" ? own(row, "version") : SCHEDULE_EXECUTION_VERSION;
    if (relation?.kind !== "schedule" || !relation.owner || !isText(project) || !isStamp(version) || version === 0) throw invalid();
    return Object.freeze({ ref: Object.freeze({ kind: "schedule" as const, id }), projectId: project as ProjectId, version, relation });
  }

  #remotePorts(): RemoteResolutionPorts {
    if (this.#remote === undefined) throw new OperationError("internal", "resource_kind_unsupported");
    return this.#remote;
  }

  #remoteRequest(id: string): ResolvedResource | null {
    const remote = this.#remotePorts();
    const row: unknown = read(() => remote.resolveRequest(id), "remote_request_read_failed");
    if (row === null) return null;
    const invalid = () => new OperationError("internal", "invalid_stored_remote_request");
    if (typeof row !== "object") throw invalid();
    const relation = copyRelation({ kind: "remote_request", submitter: own(row, "submitter") }), project = own(row, "projectId");
    if (relation?.kind !== "remote_request" || !(project === null || isText(project))) throw invalid();
    return Object.freeze({ ref: Object.freeze({ kind: "remote_request" as const, id }),
      projectId: project === null ? null : storedProjectId(project, "invalid_stored_remote_request"), version: REMOTE_REQUEST_VERSION, relation });
  }

  #workerAttempt(id: string): ResolvedResource | null {
    const remote = this.#remotePorts();
    const row: unknown = read(() => remote.resolveAttempt(id), "worker_attempt_read_failed");
    if (row === null) return null;
    const invalid = () => new OperationError("internal", "invalid_stored_worker_attempt");
    if (typeof row !== "object") throw invalid();
    const relation = copyRelation({ kind: "worker_attempt", assignee: own(row, "assignee") }), project = own(row, "projectId"), version = own(row, "version");
    if (relation?.kind !== "worker_attempt" || !(project === null || isText(project)) || !isStamp(version)) throw invalid();
    return Object.freeze({ ref: Object.freeze({ kind: "worker_attempt" as const, id }),
      projectId: project === null ? null : storedProjectId(project, "invalid_stored_worker_attempt"), version, relation });
  }

  #run(tests: TestRunResolutionPorts, id: string): ResolvedResource | null {
    const row = read(() => tests.resolveRun(id), "test_run_read_failed");
    if (row === null) return null;
    const invalid = () => new OperationError("internal", "invalid_stored_test_run");
    if (typeof row !== "object" || own(row, "runId") !== id) throw invalid();
    const registration = own(row, "registrationId"), origin = copySession(own(row, "origin"));
    if (!isText(registration) || !isRegistrationId(registration) || origin === undefined) throw invalid();
    const parent = this.#registration(registration);
    if (!parent) return null;
    return Object.freeze({ ref: Object.freeze({ kind: "test_run" as const, id }), projectId: parent.projectId, version: parent.version,
      relation: Object.freeze({ kind: "test_run" as const, origin }) });
  }

  #intent(tests: TestRunResolutionPorts, id: string, at?: ResolutionTime): ResolvedResource | null {
    const caller = at?.intentCaller;
    if (!caller) return null;
    let input: TestRunInput<"test_run.lookup_intent">;
    try {
      input = parseTestRunInput("test_run.lookup_intent", JSON.parse(id));
      if (canonicalJson(input) !== id) throw new TypeError();
    } catch { throw new OperationError("internal", "invalid_resource_reference"); }
    const parent = this.#registration(input.registrationId);
    if (!parent) return null;
    const row = read(() => tests.resolveIntent({ ...input, ...caller }), "test_intent_read_failed");
    if (row === null) return null;
    const relation = typeof row === "object" && copyRelation({ kind: "test_intent", origin: own(row, "origin") });
    if (!relation || relation.kind !== "test_intent") throw new OperationError("internal", "invalid_stored_test_intent");
    // The predicate masks the wrong principal, credential or project, and checks
    // the stored digest. An adapter returning a different request is also a miss.
    const { worktree, preset, key } = relation.origin;
    if (own(row, "mappingVersion") !== parent.version || worktree !== input.worktreePath || preset !== input.presetId || key !== input.originalKey) return null;
    return Object.freeze({ ref: Object.freeze({ kind: "test_intent" as const, id }), projectId: parent.projectId, version: parent.version, relation });
  }

  listProjects(): readonly ProjectId[] {
    const rows: unknown = read(() => this.#reader.projects(), "project_list_read_failed");
    if (!Array.isArray(rows)) throw new OperationError("internal", "invalid_stored_project");
    if (rows.length > MAX_LISTED_PROJECTS) throw new OperationError("internal", "project_list_limit_exceeded");
    const ids: ProjectId[] = [];
    for (const row of rows) {
      const id = this.#listedProject(row);
      if (id !== null) ids.push(id);
    }
    if (new Set(ids).size !== ids.length) throw new OperationError("internal", "invalid_stored_project");
    return Object.freeze(ids);
  }

  /**
   * One listed project's ID, or `null` for a project whose stored ID the
   * contract cannot carry. Since D3-2a, project creation and the Hub import
   * enforce the project ID grammar, but a database written before D3-2 can
   * still hold an ID outside it: Knowledge then accepted any trimmed ID of up
   * to 160 characters (for example `team notes` from a Hub import). Such IDs
   * stay until the operator maps them explicitly; nothing renames them. No
   * operation can name such a project, so the listing leaves it out instead
   * of refusing the whole installation because of one row. A direct lookup of
   * it still refuses only itself (`#project`). A malformed row (status,
   * non-text ID) is still `internal`.
   */
  #listedProject(row: unknown): ProjectId | null {
    if (typeof row !== "object" || row === null) throw new OperationError("internal", "invalid_stored_project");
    const id = own(row, "id");
    if (!PROJECT_STATUSES.includes(own(row, "status")) || !isText(id)) throw new OperationError("internal", "invalid_stored_project");
    try { return projectId(id); } catch { return null; }
  }

  #registration(id: string): ResolvedResource | null {
    const row: unknown = read(() => this.#reader.registration(id), "registration_read_failed");
    if (row === null) return null;
    const invalid = () => new OperationError("internal", "invalid_stored_registration");
    if (typeof row !== "object") throw invalid();
    const storedId = own(row, "id"), parent = own(row, "projectId"), incarnation = own(row, "incarnation"), version = own(row, "mappingVersion");
    if (storedId !== id || !isRegistrationId(id) || !isStamp(incarnation) || !isStamp(version) || !(parent === null || isText(parent))) throw invalid();
    if (incarnation === 0 || version === 0) throw new OperationError("internal", "registration_unstamped");
    if (version < incarnation) throw invalid();
    const project = parent === null ? null : storedProjectId(parent, "invalid_stored_registration");
    return Object.freeze({ ref: Object.freeze({ kind: "registration" as const, id }), projectId: project, version, relation: null });
  }

  #project(id: string): ResolvedResource | null {
    const row: unknown = read(() => this.#reader.project(id), "project_read_failed");
    if (row === null) return null;
    const project = this.#projectRow(row);
    if (project.id !== id) throw new OperationError("internal", "invalid_stored_project");
    return Object.freeze({ ref: Object.freeze({ kind: "project" as const, id }), projectId: project.id, version: PROJECT_VERSION, relation: null });
  }

  /** The claim reader; without one both claim kinds stay unsupported (production construction before the slot store is mounted). */
  #claimReader(): ClaimSlotResolution {
    const claims = this.#claims;
    if (!claims) throw new OperationError("internal", "resource_kind_unsupported");
    return claims;
  }

  /**
   * The time of one claim lookup: the runner's phase time when it passed one
   * (D3-5), otherwise one sample of the resolution's own clock. Either is an
   * instant of the claim time domain (`isClaimInstant`), otherwise `internal`.
   */
  #claimClock(claims: ClaimSlotResolution, at: ResolutionTime | undefined): number {
    if (at !== undefined) {
      const phase: unknown = typeof at === "object" && at !== null ? own(at, "now") : undefined;
      if (!isClaimInstant(phase)) throw new OperationError("internal", "invalid_claim_clock");
      return phase;
    }
    const now: unknown = read(() => claims.now(), "claim_clock_failed");
    if (!isClaimInstant(now)) throw new OperationError("internal", "invalid_claim_clock");
    return now;
  }

  /**
   * A live claim the reader answered, validated against the claim contract;
   * anything malformed is `internal`/`invalid_stored_claim`. The step-60
   * store already keeps worktree paths and instants within the contract's
   * grammars; this adapter checks every field again rather than trust the
   * reader, so an answer the contract cannot express (a registration ID
   * outside its grammar, a path outside `isClaimWorktreePath`, an expiry
   * outside `isClaimInstant`) never resolves: no receipt of it could be
   * decoded. A registration row itself fails earlier, as
   * `invalid_stored_registration`, and a reader that throws is
   * `claim_slot_read_failed` or `claim_read_failed`.
   */
  #storedClaim(value: unknown): StoredClaim {
    const invalid = () => new OperationError("internal", "invalid_stored_claim");
    if (typeof value !== "object" || value === null) throw invalid();
    const claimId = own(value, "claimId"), registration = own(value, "registrationId"), worktreePath = own(value, "worktreePath");
    const expiresAt = own(value, "expiresAt"), version = own(value, "version");
    const holder = copySession(own(value, "holder"));
    if (!isClaimId(claimId) || typeof registration !== "string" || !isRegistrationId(registration) || !isClaimWorktreePath(worktreePath)
      || !isClaimInstant(expiresAt) || !isStamp(version) || version === 0 || !holder) throw invalid();
    return { claimId, registrationId: registration, expiresAt, holder, version };
  }

  #claimSlot(id: string, at: ResolutionTime | undefined): ResolvedResource | null {
    const claims = this.#claimReader();
    const registration = this.#registration(id);
    if (registration === null) return null;
    const now = this.#claimClock(claims, at);
    const row: unknown = read(() => claims.reader.readSlot(id, now), "claim_slot_read_failed");
    const invalid = () => new OperationError("internal", "invalid_stored_claim_slot");
    let version = 0;
    let holder: CoordinationSessionRef | null = null;
    if (row !== null) {
      if (typeof row !== "object") throw invalid();
      const stored = own(row, "version"), claim = own(row, "claim");
      if (own(row, "registrationId") !== id || !isStamp(stored)) throw invalid();
      version = stored;
      if (claim !== null) {
        // An elapsed or foreign claim is never reported as an empty slot: the reader must have moved the version itself.
        const live = this.#storedClaim(claim);
        if (live.registrationId !== id || live.version !== version || !(now < live.expiresAt)) throw invalid();
        holder = live.holder;
      }
    }
    return Object.freeze({
      ref: Object.freeze({ kind: "project_claim" as const, id }), projectId: registration.projectId, version,
      relation: Object.freeze({ kind: "claim" as const, holder }),
    });
  }

  #claimInstance(encoded: string, at: ResolutionTime | undefined): ResolvedResource | null {
    const claims = this.#claimReader();
    const address = claimInstanceAddress(encoded);
    if (address === null) throw new OperationError("internal", "invalid_resource_reference");
    const registration = this.#registration(address.registrationId);
    if (registration === null) return null;
    const now = this.#claimClock(claims, at);
    const row: unknown = read(() => claims.reader.readClaim(address.claimId, now), "claim_read_failed");
    if (row === null) return null;
    const live = this.#storedClaim(row);
    if (live.claimId !== address.claimId) throw new OperationError("internal", "invalid_stored_claim");
    // Another registration's claim, or one no longer live at this clock, is not this instance.
    if (live.registrationId !== address.registrationId || !(now < live.expiresAt)) return null;
    return Object.freeze({
      ref: Object.freeze({ kind: "claim" as const, id: encoded }), projectId: registration.projectId, version: CLAIM_INSTANCE_VERSION,
      relation: Object.freeze({ kind: "claim" as const, holder: live.holder }),
    });
  }

  #knowledgeRecord(encoded: string): ResolvedResource | null {
    const address = knowledgeRecordAddress(encoded);
    if (address === null) throw new OperationError("internal", "invalid_resource_reference");
    const reader = this.#reader;
    let lookup: unknown;
    try { lookup = reader.knowledgeRecord; } catch { throw new OperationError("internal", "knowledge_record_read_failed"); }
    if (typeof lookup !== "function") throw new OperationError("internal", "knowledge_record_reader_missing");
    // A project's own history: the record is the project, never another one, and storage is not asked.
    if (address.kind === "project" && address.id !== address.projectId) return null;
    const row: unknown = read(() => Reflect.apply(lookup as (...values: unknown[]) => unknown, reader, [address.projectId, address.kind, address.id]),
      "knowledge_record_read_failed");
    if (row === null) return null;
    const invalid = () => new OperationError("internal", "invalid_stored_knowledge_record");
    if (typeof row !== "object") throw invalid();
    if (own(row, "projectId") !== address.projectId || own(row, "kind") !== address.kind || own(row, "id") !== address.id) throw invalid();
    let version = KNOWLEDGE_RECORD_VERSION;
    if (address.kind === "relation") {
      const stored = own(row, "mappingVersion");
      if (!Number.isSafeInteger(stored) || (stored as number) < 1) throw invalid();
      version = stored as number;
    } else if (Object.getOwnPropertyDescriptor(row, "mappingVersion") !== undefined) {
      throw invalid();
    }
    return Object.freeze({
      ref: Object.freeze({ kind: "knowledge_record" as const, id: encoded }), projectId: address.projectId, version, relation: null,
    });
  }

  #projectRow(row: unknown): { id: ProjectId } {
    if (typeof row !== "object" || row === null) throw new OperationError("internal", "invalid_stored_project");
    if (!PROJECT_STATUSES.includes(own(row, "status"))) throw new OperationError("internal", "invalid_stored_project");
    return { id: storedProjectId(own(row, "id"), "invalid_stored_project") };
  }
}
