import { projectId, registrationId, type ProjectId } from "@/shared/contracts/operations";
import { OperationError } from "../errors";
import { knowledgeRecordAddress, type KnowledgeRecordRefKind } from "../knowledge-record";
import type { ResolvedResource, ResourceRef } from "../requirements";
import type { ResourceResolver } from "../resolver";
import { absorb, isThenable } from "../synchronous";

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
/**
 * The most projects `listProjects` returns; a reader answering more is
 * refused (`internal`), never truncated. Equal to the SQLite reader's own
 * bound, which refuses first (a test compares the two).
 */
export const MAX_LISTED_PROJECTS = 1000;

const PROJECT_STATUSES: readonly unknown[] = Object.freeze(["active", "archived"]);
const isText = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const isStamp = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;

/** Data value of an own property, never an accessor and never anything inherited. */
function own(source: object, key: string): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(source, key);
  return descriptor && "value" in descriptor ? descriptor.value : undefined;
}

/** A synchronous reader answer; a throw or a thenable (absorbed) is `internal`/`reason`. */
function read<T>(lookup: () => T, reason: string): T {
  let answer: T;
  try { answer = lookup(); } catch { throw new OperationError("internal", reason); }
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
 * `project`, `registration` and `knowledge_record` only. Every other kind throws
 * `internal`/`resource_kind_unsupported`: it fails closed and never answers
 * `not_found`, so an operation that names such a kind cannot be mistaken for
 * one on a missing resource (those kinds arrive with slice 4).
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

  constructor(reader: ProjectDirectoryReader) {
    if (typeof reader?.registration !== "function" || typeof reader.project !== "function" || typeof reader.projects !== "function") {
      throw new TypeError("Invalid project directory reader.");
    }
    this.#reader = reader;
  }

  resolve(ref: ResourceRef): ResolvedResource | null {
    if (typeof ref !== "object" || ref === null) throw new OperationError("internal", "invalid_resource_reference");
    const kind = own(ref, "kind"), id = own(ref, "id");
    if (!isText(id)) throw new OperationError("internal", "invalid_resource_reference");
    switch (kind) {
      case "registration": return this.#registration(id);
      case "project": return this.#project(id);
      case "knowledge_record": return this.#knowledgeRecord(id);
      default: throw new OperationError("internal", "resource_kind_unsupported");
    }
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
