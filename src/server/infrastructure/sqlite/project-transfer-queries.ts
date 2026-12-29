import type Database from "better-sqlite3";
import {
  assertAttachmentCapacity, KnowledgeError, MAX_TRANSFER_DATA_BYTES, ProjectTransferError, transferDataTooLarge,
  type KnowledgeImportOrigin, type KnowledgeProjectSnapshot, type ProjectImportCounts, type ProjectImportScope, type ProjectRecordCounts,
} from "@/server/modules/knowledge";
import { isKnowledgeProjectId } from "@/server/modules/identity";
import { PROJECT_CREATION_PROJECT_LIMIT } from "./project-creation-queries";
import { readsBack } from "./stored-text";

type Row = Record<string, unknown>;
type RecordKey = keyof ProjectRecordCounts;

/** The record tables of a project in the order their references need, with every column a bundle carries. */
const RECORDS: ReadonlyArray<{ key: RecordKey; kind: string | null; table: string; columns: readonly string[]; unique?: readonly string[] }> = [
  { key: "threads", kind: "thread", table: "knowledge_threads", columns: ["id", "project_id", "title", "body", "revision", "created_by", "created_at", "updated_at"] },
  { key: "tasks", kind: "task", table: "knowledge_tasks",
    columns: ["id", "project_id", "title", "description", "status", "priority", "revision", "created_by", "created_at", "updated_at", "current_state_json"] },
  { key: "memories", kind: "memory", table: "knowledge_memories",
    columns: ["id", "project_id", "title", "body", "category", "tags_json", "legacy_id", "sources_json", "status", "superseded_by_json", "approval_json", "revision", "created_by", "created_at", "updated_at"] },
  { key: "replies", kind: "reply", table: "knowledge_replies", columns: ["id", "project_id", "thread_id", "body", "revision", "created_by", "created_at", "updated_at"] },
  { key: "relations", kind: "relation", table: "knowledge_relations",
    columns: ["id", "project_id", "type", "source_kind", "source_id", "target_kind", "target_id", "revision", "created_by", "created_at"],
    unique: ["project_id", "type", "source_kind", "source_id", "target_kind", "target_id"] },
  { key: "attachments", kind: null, table: "knowledge_attachments",
    columns: ["id", "project_id", "record_kind", "record_id", "filename", "media_type", "size", "sha256", "created_by", "created_at"] },
  { key: "importSources", kind: null, table: "knowledge_import_sources",
    columns: ["id", "project_id", "source_id", "source_repository", "source_commit", "source_path", "legacy_id", "source_sha256", "mapping_version", "target_kind", "target_id", "original_payload_json", "created_at", "target_revision"],
    unique: ["project_id", "source_id", "legacy_id", "source_path"] },
];
const PROJECT_COLUMNS = ["id", "name", "status", "revision", "created_at", "updated_at"] as const;
const HISTORY_COLUMNS = ["project_id", "record_kind", "record_id", "operation", "previous_json", "principal_id", "authentication_method", "revision", "created_at"] as const;
/** The schema step that creates `knowledge_import_origins`. At or above it the table is read as it is, so a damaged schema is never taken for an older one. */
const IMPORT_ORIGINS_SCHEMA = 64;
const ORIGIN_COLUMNS = ["project_id", "source_id", "derivation_project_id"] as const;
/** The bytes an export takes for one import origin besides its three values. */
const ORIGIN_OVERHEAD_BYTES = JSON.stringify(Object.fromEntries(ORIGIN_COLUMNS.map(column => [column, ""]))).length;
/** The text columns that decide how large an export is. */
const TEXT_COLUMNS = {
  knowledge_threads: ["body"], knowledge_replies: ["body"], knowledge_tasks: ["description", "current_state_json"], knowledge_memories: ["body", "sources_json"],
  knowledge_history: ["previous_json"], knowledge_import_sources: ["original_payload_json"],
} as const;

/** Rows per statement. The security fence checks every statement, so a statement per row would hold the event loop for a large bundle. */
const BATCH_ROWS = 100;
function* batches<T>(rows: readonly T[]): Generator<readonly T[]> { for (let start = 0; start < rows.length; start += BATCH_ROWS) yield rows.slice(start, start + BATCH_ROWS); }
const marks = (size: number) => Array.from({ length: size }, () => "?").join(",");
const tupleMarks = (size: number, columns: number) => Array.from({ length: size }, () => `(${marks(columns)})`).join(",");

/** What makes `origin` no import origin of the project, whose origins all name the former project ID `former`, or null. A historical ID is any 1 to 160 UTF-16 units: white space at its ends, U+FEFF and U+0000 are part of it, and IDs compare exactly. */
function originProblem(projectId: string, origin: KnowledgeImportOrigin, former: string): string | null {
  const historical = (value: unknown) => typeof value === "string" && value.length >= 1 && value.length <= 160 && Buffer.from(value, "utf8").toString("utf8") === value;
  if (Object.keys(origin).sort().join("\0") !== [...ORIGIN_COLUMNS].sort().join("\0") || !historical(origin.source_id) || !historical(origin.derivation_project_id)) return "is not readable";
  if (isKnowledgeProjectId(origin.derivation_project_id)) return "names a former project ID inside the project ID grammar";
  if (origin.project_id !== projectId) return "names another project";
  return origin.derivation_project_id === former ? null : "names a second former project ID";
}

const conflict = (message: string) => new ProjectTransferError("bundle_record_conflict", message);

/**
 * The storage side of the logical project transfer. It opens no connection
 * and runs no authorization; the caller holds the admitted phase.
 *
 * An import writes the bundle's records with their own IDs, authors and
 * times, and nothing that carries authority: no principal, credential, grant,
 * role, registration, startup selection, schedule, session, claim or
 * idempotency record. The one row in the importer's name is a `project` history entry, whose
 * previous state counts the history rows the import wrote directly before it
 * (`import.historyRows`). An approval among those rows was given in another
 * installation, so `collectTaskStateFacts` never reads it as the owner's here.
 *
 * An import origin (step 64) travels with its project as metadata. It creates
 * no batch, grant or mapping, and it never changes how a source record the
 * installation already holds is read ({@link originsToAdd}).
 */
export class ProjectTransferQueries {
  constructor(private readonly database: Database.Database) {}

  snapshot(projectId: string): KnowledgeProjectSnapshot | null {
    const project = this.database.prepare("SELECT * FROM knowledge_projects WHERE id = ?").get(projectId) as Row | undefined;
    if (!project) return null;
    let text = 0;
    for (const [table, columns] of Object.entries(TEXT_COLUMNS)) {
      const size = columns.map(column => `coalesce(length(${column}),0)`).join("+");
      text += (this.database.prepare(`SELECT coalesce(sum(${size}),0) AS total FROM ${table} WHERE project_id = ?`).get(projectId) as { total: number }).total;
    }
    // Every character takes at least one byte of the export, and so does every byte of an import origin, U+0000 included.
    if (this.schemaVersion() >= IMPORT_ORIGINS_SCHEMA) {
      const size = [...ORIGIN_COLUMNS.map(column => `octet_length(${column})`), ORIGIN_OVERHEAD_BYTES].join("+");
      text += (this.database.prepare(`SELECT coalesce(sum(${size}),0) AS total FROM knowledge_import_origins WHERE project_id = ?`).get(projectId) as { total: number }).total;
    }
    if (text > MAX_TRANSFER_DATA_BYTES) throw transferDataTooLarge();
    const table = (name: string) => this.database.prepare(`SELECT * FROM ${name} WHERE project_id = ? ORDER BY id`).all(projectId) as Row[];
    const threads = table("knowledge_threads"), replies = table("knowledge_replies"), tasks = table("knowledge_tasks"), memories = table("knowledge_memories");
    const relations = table("knowledge_relations"), attachments = table("knowledge_attachments");
    const history = table("knowledge_history").map(({ id, ...row }, index) => { void id; return { ordinal: index + 1, ...row }; });
    const importSources = table("knowledge_import_sources").map(({ batch_id, ...row }) => { void batch_id; return row; });
    const required = new Set<string>();
    for (const row of [...threads, ...replies, ...tasks, ...memories, ...relations, ...history, ...attachments] as Row[]) {
      for (const key of ["created_by", "principal_id"]) if (typeof row[key] === "string") required.add(row[key] as string);
    }
    for (const row of memories) {
      if (typeof row.approval_json !== "string" || !row.approval_json) continue;
      const approval = JSON.parse(row.approval_json) as { principalId?: unknown };
      if (typeof approval.principalId === "string") required.add(approval.principalId);
    }
    const importOrigins = [...this.storedOrigins(projectId)];
    if (importOrigins.length) {
      // Changed text could prove what the stored bytes do not: a source ID that of another source, a path the hash in the record's ID.
      this.assertExact("source_id", importSources);
      const held = new Set<unknown>(importOrigins.map(origin => origin.source_id));
      this.assertExact("source_path", importSources.filter(row => held.has(row.source_id)));
    }
    return { project, threads, replies, tasks, memories, relations, history, attachments, importSources, ...(importOrigins.length ? { importOrigins } : {}), requiredPrincipals: [...required].sort() };
  }

  /**
   * The first of `ids` with no `remote_principals` row, or null. The reserved
   * operator author (step 56) is found only as the row the schema admits.
   */
  missingPrincipal(ids: readonly string[]): string | null {
    const present = this.database.prepare("SELECT 1 FROM remote_principals WHERE id = ?");
    for (const id of ids) if (!present.get(id)) return id;
    return null;
  }

  /** Refuses what {@link write} would refuse. Writes nothing. */
  check(snapshot: KnowledgeProjectSnapshot, scope: Pick<ProjectImportScope, "destination" | "limits">): void {
    this.plan(snapshot, scope);
  }

  /** The same check, then every row, in one immediate transaction. */
  write(snapshot: KnowledgeProjectSnapshot, scope: ProjectImportScope): ProjectImportCounts {
    return this.database.transaction((): ProjectImportCounts => {
      const { added, origins, stored } = this.plan(snapshot, scope);
      const counts = (count: (key: RecordKey) => number) => Object.fromEntries(RECORDS.map(({ key }) => [key, count(key)])) as ProjectRecordCounts;
      const result = { added: counts(key => added[key].length), present: counts(key => snapshot[key].length - added[key].length) };
      const projectId = snapshot.project.id as string;
      if (stored && origins.length === 0 && RECORDS.every(({ key }) => added[key].length === 0)) return result;
      // The project's row is the first protected one, new or changed, and it is written after the bulk. From that row until COMMIT ends,
      // a killed process can leave an installation that needs `auth fence resume`, which revokes every credential.
      // SQLite ends the deferral with the outermost transaction, so this must never run inside another one.
      if (!stored) this.database.pragma("defer_foreign_keys = ON");
      for (const { key, table, columns } of RECORDS) this.insert(table, columns, added[key]);
      this.insert("knowledge_import_origins", ORIGIN_COLUMNS, origins);
      const written = new Set(RECORDS.flatMap(({ key, kind }) => kind ? added[key].map(row => `${kind}:${String(row.id)}`) : []));
      const history = stored ? snapshot.history.filter(entry => written.has(`${String(entry.record_kind)}:${String(entry.record_id)}`)) : snapshot.history;
      this.insert("knowledge_history", HISTORY_COLUMNS, history);
      if (!stored) this.insert("knowledge_projects", PROJECT_COLUMNS, [snapshot.project]);
      const imported = { historyRows: history.length };
      let revision = snapshot.project.revision as number;
      if (stored) {
        revision = stored.revision + 1;
        const changed = this.database.prepare("UPDATE knowledge_projects SET revision = ?, updated_at = ? WHERE id = ? AND revision = ?").run(revision, scope.at, projectId, stored.revision);
        if (changed.changes !== 1) throw new Error("The destination project changed inside its own transaction.");
      }
      const previous = stored
        ? { id: projectId, name: stored.name, status: stored.status, revision: stored.revision, createdAt: stored.created_at, updatedAt: stored.updated_at, import: imported }
        : { import: imported };
      this.insert("knowledge_history", HISTORY_COLUMNS, [{
        project_id: projectId, record_kind: "project", record_id: projectId, operation: stored ? "updated" : "created", previous_json: JSON.stringify(previous),
        principal_id: scope.author.principalId, authentication_method: scope.author.authenticationMethod, revision, created_at: scope.at,
      }]);
      if (!stored) this.database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES('project.created',?,?,?)")
        .run(scope.author.principalId, JSON.stringify({ projectId, revision, status: "active", registration: null, imported: true }), scope.at);
      return result;
    }).immediate();
  }

  private plan(snapshot: KnowledgeProjectSnapshot, { destination, limits }: Pick<ProjectImportScope, "destination" | "limits">) {
    const projectId = snapshot.project.id as string;
    const stored = this.destination(projectId, destination);
    const missing = this.missingPrincipal(snapshot.requiredPrincipals);
    if (missing !== null) throw new ProjectTransferError("bundle_author_missing", `Required historical principal is missing: ${missing}`);
    if (snapshot.history.some(entry => entry.project_id !== projectId)) throw new KnowledgeError("invalid_request", "Foreign project record in knowledge_history.");
    const added = {} as Record<RecordKey, Row[]>;
    for (const { key, table, columns, unique } of RECORDS) {
      const rows = added[key] = [] as Row[], ids = new Set<unknown>(), tuples = new Set<string>(), shape = [...columns].sort().join("\0");
      const byId = this.batched(size => `SELECT ${columns.join(",")} FROM ${table} WHERE id IN (${marks(size)})`);
      const byTuple = unique && this.batched(size => `SELECT 1 FROM ${table} WHERE (${unique.join(",")}) IN (VALUES ${tupleMarks(size, unique.length)}) LIMIT 1`);
      for (const batch of batches(snapshot[key])) {
        const incoming = batch.map((original): Row => {
          // Exports before schema 33 have no task state column; a missing state means none was recorded.
          const row = key === "tasks" && !("current_state_json" in original) ? { ...original, current_state_json: null } : original;
          if (Object.keys(row).sort().join("\0") !== shape) throw new KnowledgeError("invalid_request", `Invalid ${table} record shape.`);
          if (row.project_id !== projectId) throw new KnowledgeError("invalid_request", `Foreign project record in ${table}.`);
          // The schema stores no relation of a memory; its CHECK would fail past the commit point.
          if (key === "relations" && (row.source_kind === "memory" || row.target_kind === "memory")) throw new KnowledgeError("invalid_request", "A relation names a memory.");
          if (ids.has(row.id)) throw conflict(`The export repeats an ID in ${table}.`);
          ids.add(row.id);
          return row;
        });
        const present = new Map((byId(incoming.length).all(...incoming.map(row => row.id)) as Row[]).map(row => [row.id, row]));
        const missing = incoming.filter(row => {
          const existing = present.get(row.id);
          if (existing && columns.some(column => existing[column] !== row[column])) throw conflict(`A record of ${table} exists with other content or in another project.`);
          return !existing;
        });
        rows.push(...missing);
        if (!unique || !byTuple) continue;
        // As SQLite's UNIQUE: a row with a null in the tuple repeats nothing.
        const distinct = (row: Row) => unique.every(column => row[column] !== null), values = (row: Row) => unique.map(column => row[column]);
        for (const row of incoming.filter(distinct)) {
          const tuple = JSON.stringify(values(row));
          if (tuples.has(tuple)) throw conflict(`The export repeats a record in ${table}.`);
          tuples.add(tuple);
        }
        const compared = missing.filter(distinct);
        if (compared.length && byTuple(compared.length).get(...compared.flatMap(values))) throw conflict(`The same record of ${table} exists under another ID.`);
      }
    }
    if (added.attachments.length) {
      const used = this.database.prepare("SELECT coalesce(sum(size),0) AS bytes, count(*) AS files FROM knowledge_attachments WHERE project_id = ?").get(projectId) as { bytes: number; files: number };
      assertAttachmentCapacity(limits, used, { bytes: added.attachments.reduce((sum, row) => sum + Number(row.size), 0), files: added.attachments.length });
    }
    return { added, origins: this.originsToAdd(projectId, snapshot.importOrigins, added.importSources), stored };
  }

  /**
   * The bundle's import origins that the project lacks, after refusing what
   * contradicts the stored ones. The stored and the incoming origins decide
   * alone: neither side needs a source record or a batch for a conflict.
   *
   * - One former project ID covers all origins of a project, stored and new.
   * - A bundle adds no record to a source with a stored origin unless it
   *   carries the same origin. Records the project already holds are present.
   * - A new origin is refused when the project already holds a record of that
   *   source: it would change how that record is read, or attribute it.
   *
   * A local batch of the source that left no record is no contradiction. It
   * stays as it is, and the origin blocks it as any new import of the source.
   */
  private originsToAdd(projectId: string, incoming: KnowledgeImportOrigin[] | undefined, sources: readonly Row[]): KnowledgeImportOrigin[] {
    if (incoming && this.schemaVersion() < IMPORT_ORIGINS_SCHEMA) throw new ProjectTransferError("bundle_unsupported", "This installation's schema has no import origins.");
    const origins = incoming ?? [], carried = new Set<unknown>();
    for (const origin of origins) {
      const problem = originProblem(projectId, origin, origins[0]!.derivation_project_id) ?? (carried.has(origin.source_id) ? "repeats a source" : null);
      if (problem) throw new KnowledgeError("invalid_request", `An import origin of the export ${problem}.`);
      carried.add(origin.source_id);
    }
    if (incoming?.length === 0) throw new KnowledgeError("invalid_request", "An import origin of the export is missing from a declared list.");
    // Every stored origin is checked, but only those of the bundle's sources are kept.
    const named = new Set<unknown>([...carried, ...sources.map(row => row.source_id)]), held = new Set<unknown>();
    let former: string | undefined;
    for (const origin of this.storedOrigins(projectId)) {
      former = origin.derivation_project_id;
      if (named.has(origin.source_id)) held.add(origin.source_id);
    }
    if (origins.length && former !== undefined && origins[0]!.derivation_project_id !== former) throw conflict("The project's import origins name another former project ID.");
    if (sources.some(row => held.has(row.source_id) && !carried.has(row.source_id))) throw conflict("The export adds records to an import source without its stored origin.");
    const missing = origins.filter(origin => !held.has(origin.source_id));
    const recorded = this.batched(size => `SELECT 1 FROM knowledge_import_sources WHERE project_id = ? AND source_id IN (${marks(size)}) LIMIT 1`);
    for (const batch of batches(missing)) {
      if (recorded(batch.length).get(projectId, ...batch.map(origin => origin.source_id))) throw conflict("The project holds records of an import source without the origin the export names.");
    }
    return missing;
  }

  private schemaVersion(): number {
    return (this.database.prepare("SELECT max(version) AS version FROM schema_migrations").get() as { version: number }).version;
  }

  /**
   * The project's stored import origins by source ID; none below step 64.
   * Refuses one whose bytes do not read back or that breaks the rules of a set;
   * the primary key already excludes a repeated source. Read in pages: `all`
   * would hold every row, and the fence checks every step of an iterator.
   */
  private *storedOrigins(projectId: string): Generator<KnowledgeImportOrigin> {
    if (this.schemaVersion() < IMPORT_ORIGINS_SCHEMA) return;
    const page = (after: ">=" | ">") => this.database.prepare(`SELECT source_id,derivation_project_id,CAST(source_id AS BLOB) AS source_bytes,CAST(derivation_project_id AS BLOB) AS derivation_bytes
      FROM knowledge_import_origins WHERE project_id = ? AND source_id ${after} ? ORDER BY source_id LIMIT ${BATCH_ROWS}`);
    const next = page(">");
    let rows = page(">=").all(projectId, "") as Array<{ source_id: string; derivation_project_id: string; source_bytes: unknown; derivation_bytes: unknown }>, former: string | undefined;
    while (rows.length) {
      for (const { source_id, derivation_project_id, source_bytes, derivation_bytes } of rows) {
        const origin = { project_id: projectId, source_id, derivation_project_id };
        const exact = readsBack(source_id, source_bytes) && readsBack(derivation_project_id, derivation_bytes);
        const problem = exact ? originProblem(projectId, origin, former ??= derivation_project_id) : "is not valid UTF-8 text";
        if (problem) throw new KnowledgeError("invalid_request", `A stored import origin of the project ${problem}.`);
        yield origin;
      }
      rows = rows.length < BATCH_ROWS ? [] : next.all(projectId, rows.at(-1)!.source_id) as typeof rows;
    }
  }

  /** Refuses import source rows, as read, whose `column` is not the stored bytes. Only text with U+FFFD can differ from them; bound again, it then matches no row. */
  private assertExact(column: "source_id" | "source_path", rows: readonly Row[]): void {
    const matching = this.batched(size => `SELECT count(*) AS count FROM knowledge_import_sources WHERE (id,${column}) IN (VALUES ${tupleMarks(size, 2)})`);
    const text = (row: Row) => typeof row[column] === "string";
    for (const batch of batches(rows.filter(row => !text(row) || (row[column] as string).includes("\ufffd")))) {
      const { count } = matching(batch.length).get(...batch.flatMap(row => [row.id, row[column]])) as { count: number };
      if (count !== batch.length || !batch.every(text)) throw new KnowledgeError("invalid_request", `An import ${column === "source_id" ? "source ID" : "source path"} of the project is not valid UTF-8 text.`);
    }
  }

  /** The stored project an import adds to; null once a new project of that ID may be created. */
  private destination(projectId: string, destination: ProjectImportScope["destination"]) {
    if (destination === null) {
      // The three namespaces never share an ID (as `ProjectCreationQueries`).
      const taken = this.database.prepare(`SELECT 1 FROM knowledge_projects WHERE id=? UNION ALL SELECT 1 FROM projects WHERE id=?
        UNION ALL SELECT 1 FROM remote_project_identities WHERE id=? LIMIT 1`).get(projectId, projectId, projectId);
      if (taken) throw new ProjectTransferError("project_exists", "Knowledge project already exists or has an invalid ID.");
      const { count } = this.database.prepare("SELECT count(*) AS count FROM knowledge_projects").get() as { count: number };
      if (count >= PROJECT_CREATION_PROJECT_LIMIT) throw new ProjectTransferError("project_limit", "The installation has its maximum number of projects.");
      return null;
    }
    if (destination.projectId !== projectId) throw new ProjectTransferError("bundle_project_mismatch", "The export belongs to another project.");
    const stored = this.database.prepare("SELECT * FROM knowledge_projects WHERE id = ?").get(projectId) as
      { name: string; status: string; revision: number; created_at: string; updated_at: string } | undefined;
    if (!stored) throw new KnowledgeError("not_found", "Knowledge project not found.");
    if (stored.status !== "active") throw new ProjectTransferError("project_archived", "The destination project is archived.");
    if (stored.revision >= Number.MAX_SAFE_INTEGER) throw new ProjectTransferError("revision_exhausted", "The destination project's revision cannot advance.");
    return stored;
  }

  private insert(table: string, columns: readonly string[], rows: readonly Row[]): void {
    const statement = this.batched(size => `INSERT INTO ${table} (${columns.join(",")}) VALUES ${tupleMarks(size, columns.length)}`);
    for (const batch of batches(rows)) statement(batch.length).run(...batch.flatMap(row => columns.map(column => row[column])));
  }

  /** One prepared statement per batch size: the full one and the rest. */
  private batched(sql: (size: number) => string): (size: number) => Database.Statement {
    const statements = new Map<number, Database.Statement>();
    return size => {
      let statement = statements.get(size);
      if (!statement) statements.set(size, statement = this.database.prepare(sql(size)));
      return statement;
    };
  }
}
