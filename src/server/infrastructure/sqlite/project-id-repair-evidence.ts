import { createHash, type Hash } from "node:crypto";
import type Database from "better-sqlite3";
import { z } from "zod";
import { SECURITY_FENCE_SCHEMA_VERSION, SUPPORTED_SCHEMA_VERSION } from "./migration-registry";
import { canonicalJson, UPGRADE_PLAN_LIMITS } from "./upgrade-contract";
import { inspectProjectIds, PROJECT_ID_GRAMMAR } from "./upgrade-project-ids";

/**
 * The durable evidence of the offline project ID repair: which old ID became
 * which new one, which Hub sources each project had, and which import results
 * were published then.
 *
 * It has two parts, written in the repair's own transaction:
 *
 * - the receipt, one reserved row of `controller_settings`, a table the
 *   security fence covers since step 49;
 * - audit events: chunks with the exact entries, then one final applied event.
 *   The audit table is not fenced, so the receipt carries their ID range and
 *   digest and authenticates them.
 *
 * The caller must hold the database's ownership and a trusted fence. This
 * module proves that the parts agree with each other and with the current rows;
 * it cannot see a rewrite of both the receipt and the events. An old ID in the
 * evidence is data: it opens no project and grants nothing.
 *
 * The evidence holds project IDs, source IDs and digests. A repository path,
 * an error text or an author is only part of a digest, never stored here.
 */

/** The reserved `controller_settings` key of the receipt. */
export const PROJECT_ID_REPAIR_SETTING = "project_id_repair";
/** The audit event types of the evidence chunks and of the final commit evidence. */
export const PROJECT_ID_REPAIR_EVENTS = { chunk: "knowledge.project_id_repair_evidence", applied: "knowledge.project_ids_repair_applied" } as const;
/**
 * Hard bounds. A repair beyond them is refused, never truncated;
 * {@link inspectRepairEvidenceCapacity} finds that before anything is written.
 * `mappings` is the repair plan's own bound, from the same constant. The most
 * entries at their widest take fewer than `chunks` chunks.
 */
export const PROJECT_ID_REPAIR_LIMITS = { mappings: UPGRADE_PLAN_LIMITS.acts, sources: 100_000, results: 100_000, chunks: 4_096, chunkEntries: 500, chunkBytes: 64 * 1024, receiptBytes: 4_096 } as const;

const ACTOR = "local-cli";
/** The step that creates `knowledge_import_origins`; a literal, as in the origin readers, so that no migration is imported. */
const IMPORT_ORIGIN_STEP = 64;
/**
 * The schemas a repair can have run at, so the only ones a receipt can name:
 * the released 49 and the transition's target 64 with a pending marker, as in
 * the plan reader. No build wrote one between them. The 64 is a literal because
 * the evidence is durable: a later supported version must be added here, not
 * replace it.
 */
const RECEIPT_SCHEMA = z.union([z.literal(SECURITY_FENCE_SCHEMA_VERSION), z.literal(64)]);
/** The most UTF-16 units of an old project ID and of a source ID, as every release that wrote them allowed, and the most UTF-8 bytes of that many. */
const ID_UNITS = 160, ID_BYTES = ID_UNITS * 3;
/** What a chunk's own fields may take of {@link PROJECT_ID_REPAIR_LIMITS}.chunkBytes. */
const CHUNK_ENVELOPE_BYTES = 512;
/** The largest cell of an import result read together with its row, above every bounded value a release wrote, and the slice in which a larger one is read. */
const RESULT_CELL_BYTES = 16 * 1024, RESULT_SLICE_BYTES = 1024 * 1024;
const HEX64 = /^[0-9a-f]{64}$/, UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** Why evidence is refused. The names are fixed; no stored value is part of one. */
export type RepairEvidenceRefusal =
  // The stored evidence.
  | "receipt_missing" | "receipt_malformed" | "receipt_foreign" | "receipt_schema" | "events_mismatch" | "applied_event_mismatch" | "evidence_damaged" | "evidence_malformed"
  // The current rows against it.
  | "old_id_present" | "project_missing" | "invalid_ids_remain" | "sources_changed" | "source_unreadable" | "results_changed" | "result_unreadable" | "import_conflict" | "import_link_conflict"
  | "origin_conflict" | "origins_missing"
  // The writer's and the preflight's input and state, and an iterator without verified evidence.
  | "transaction_required" | "context_invalid" | "mappings_invalid" | "state_unsupported" | "evidence_present" | "new_id_present" | "evidence_bounds" | "events_not_contiguous" | "evidence_unverified";

export class RepairEvidenceError extends Error {
  constructor(readonly reason: RepairEvidenceRefusal) {
    super(`The project ID repair evidence was refused (${reason}).`);
    this.name = "RepairEvidenceError";
  }
}
function refuse(reason: RepairEvidenceRefusal): never { throw new RepairEvidenceError(reason); }

/** One repaired ID: `from` as it was stored, `to` in the contract grammar. */
export interface RepairMapping { readonly from: string; readonly to: string }
/** The run that writes the evidence: the approved plan's hash, this run's receipt (a UUID) and its one time. */
export interface RepairEvidenceContext { readonly plan: string; readonly receipt: string; readonly at: string }
/** The stored receipt. `schema` is the schema at the repair, 49 or 64; the counts are those of the entries. */
export interface RepairReceipt {
  readonly format: 1;
  readonly plan: string;
  readonly receipt: string;
  readonly installation: string;
  readonly schema: number;
  readonly mappings: number;
  readonly sources: number;
  readonly results: number;
  /** The first chunk's and the applied event's `controller_audit_events.id`; every ID between them is a chunk. */
  readonly events: { readonly first: number; readonly last: number };
  readonly digest: string;
  readonly at: string;
}
/** Evidence {@link readRepairEvidence} verified. The iterators accept only the object it returned, on the same connection. */
export interface VerifiedRepairEvidence {
  readonly state: "verified";
  readonly receipt: RepairReceipt;
  /** Recorded source pairs without an import origin. Above zero only before the upgrade's origin act; a completed upgrade needs them all. */
  readonly missingOrigins: number;
}
export type RepairEvidence = { readonly state: "absent" } | VerifiedRepairEvidence | { readonly state: "refused"; readonly reason: RepairEvidenceRefusal };

const count = (most: number) => z.number().int().min(0).max(most);
const canonicalTime = (value: string) => { const time = Date.parse(value); return Number.isFinite(time) && new Date(time).toISOString() === value; };
const contextFields = { plan: z.string().regex(HEX64), receipt: z.string().regex(UUID), at: z.string().refine(canonicalTime) };
const contextSchema = z.object(contextFields).strict();
const receiptSchema = z.object({
  format: z.literal(1), ...contextFields, installation: z.string().regex(HEX64), digest: z.string().regex(HEX64),
  schema: RECEIPT_SCHEMA,
  mappings: count(PROJECT_ID_REPAIR_LIMITS.mappings).min(1), sources: count(PROJECT_ID_REPAIR_LIMITS.sources), results: count(PROJECT_ID_REPAIR_LIMITS.results),
  events: z.object({ first: z.number().int().positive(), last: z.number().int().positive() }).strict()
    .refine(events => events.last > events.first && events.last - events.first <= PROJECT_ID_REPAIR_LIMITS.chunks),
}).strict();
/** A project entry opens its group; its sources follow, then its results. The IDs are separate JSON strings, never joined. */
const entrySchema = z.union([
  z.tuple([z.literal("project"), z.string(), z.string()]),
  z.tuple([z.literal("source"), z.string()]),
  z.tuple([z.literal("result"), z.string().regex(HEX64)]),
]);
type Entry = z.infer<typeof entrySchema>;
const chunkSchema = z.object({ format: z.literal(1), plan: contextFields.plan, receipt: contextFields.receipt, chunk: count(PROJECT_ID_REPAIR_LIMITS.chunks),
  entries: z.array(entrySchema).min(1).max(PROJECT_ID_REPAIR_LIMITS.chunkEntries) }).strict();

const sha256 = (value: Buffer | string) => createHash("sha256").update(value).digest("hex");
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
/** A string of 1 to 160 UTF-16 units that UTF-8 keeps: a lone surrogate would become another ID. */
const storableId = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= ID_UNITS && Buffer.from(value, "utf8").toString("utf8") === value;
const oldProjectId = (value: unknown): value is string => storableId(value) && !PROJECT_ID_GRAMMAR.test(value);

/** Stored bytes as the exact text, or null when they are missing or not valid UTF-8. A leading U+FEFF is kept. */
function decoded(bytes: unknown): string | null {
  if (!Buffer.isBuffer(bytes)) return null;
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
}
/** A project or source ID as SQL: its bytes, because SQLite's text functions stop at U+0000, or NULL when it is longer than any release wrote. The size comes from the record header, so such a value is not read. */
const idBytes = (column: string) => `CASE WHEN octet_length(${column})<=${ID_BYTES} THEN CAST(${column} AS BLOB) END`;
/** The stored source ID from its storage class and {@link idBytes}; null when no release could have written it. */
function storedSourceId(type: unknown, bytes: unknown): string | null {
  const id = type === "text" ? decoded(bytes) : null;
  return storableId(id) ? id : null;
}

/** The value of `text` when it is the canonical JSON of the schema's shape; null for any other spelling, a duplicate key included. */
function canonical<T>(schema: z.ZodType<T>, text: string | null): T | null {
  if (text === null) return null;
  try {
    const value: unknown = JSON.parse(text), parsed = schema.safeParse(value);
    return parsed.success && canonicalJson(value) === text ? parsed.data : null;
  } catch { return null; }
}

interface DatabaseState { readonly schema: number; readonly installation: string; readonly marker: unknown; readonly origins: boolean }
function databaseState(database: Database.Database): DatabaseState {
  const schema = database.prepare("SELECT max(version) FROM schema_migrations").pluck().get() as number;
  return {
    schema, installation: database.prepare("SELECT installation FROM security_checkpoint WHERE singleton=1").pluck().get() as string,
    marker: schema > SECURITY_FENCE_SCHEMA_VERSION ? database.prepare("SELECT state FROM upgrade_marker WHERE singleton=1").pluck().get() : undefined,
    origins: schema >= IMPORT_ORIGIN_STEP,
  };
}

/** The stored receipt, or null when the reserved key is free. Refuses anything but the writer's own spelling. */
function storedReceipt(database: Database.Database): RepairReceipt | null {
  const row = database.prepare(`SELECT updated_at AS at,CASE WHEN typeof(value_json)='text' AND octet_length(value_json)<=${PROJECT_ID_REPAIR_LIMITS.receiptBytes} THEN CAST(value_json AS BLOB) END AS value
    FROM controller_settings WHERE key=?`).get(PROJECT_ID_REPAIR_SETTING) as { at: unknown; value: unknown } | undefined;
  if (!row) return null;
  const receipt = canonical(receiptSchema, decoded(row.value));
  return receipt && row.at === receipt.at ? receipt : refuse("receipt_malformed");
}
/** Every repair event of the audit table. The type has no index, so this reads the whole table once. */
function repairEvents(database: Database.Database): { count: number; first: number | null; last: number | null } {
  return database.prepare("SELECT count(*) AS count,min(id) AS first,max(id) AS last FROM controller_audit_events WHERE event_type IN (?,?)")
    .get(PROJECT_ID_REPAIR_EVENTS.chunk, PROJECT_ID_REPAIR_EVENTS.applied) as { count: number; first: number | null; last: number | null };
}
/** The bounded details of one repair event of this receipt, or null when the row is another one. Leaves no statement open. */
function eventDetails(database: Database.Database, id: number, type: string, at: string): Buffer | null {
  const details = database.prepare(`SELECT CASE WHEN typeof(details_json)='text' AND octet_length(details_json)<=${PROJECT_ID_REPAIR_LIMITS.chunkBytes} THEN CAST(details_json AS BLOB) END
    FROM controller_audit_events WHERE id=? AND event_type=? AND actor=? AND created_at=?`).pluck().get(id, type, ACTOR, at);
  return Buffer.isBuffer(details) ? details : null;
}
/** The exact text of the applied event of a receipt. */
const appliedDetails = ({ plan, receipt, installation, schema, mappings, sources, results, events, digest }: RepairReceipt) =>
  canonicalJson({ format: 1, plan, receipt, installation, schema, mappings, sources, results, chunks: events.last - events.first, digest });
const appliedEventMatches = (database: Database.Database, receipt: RepairReceipt) =>
  eventDetails(database, receipt.events.last, PROJECT_ID_REPAIR_EVENTS.applied, receipt.at)?.equals(Buffer.from(appliedDetails(receipt), "utf8")) === true;

/** The digest over the chunks' own digests, in order. */
const evidenceDigest = (chunks: readonly string[]) => sha256(["worktree-control project-id-repair 1", ...chunks].join("\n"));
/** The digest of every chunk's stored bytes, once their digest is the receipt's. Nothing is interpreted before that. */
function chunkDigests(database: Database.Database, receipt: RepairReceipt): string[] {
  const chunks: string[] = [];
  for (let id = receipt.events.first; id < receipt.events.last; id++) {
    const details = eventDetails(database, id, PROJECT_ID_REPAIR_EVENTS.chunk, receipt.at);
    chunks.push(sha256(details ?? refuse("evidence_damaged")));
  }
  return evidenceDigest(chunks) === receipt.digest ? chunks : refuse("evidence_damaged");
}

interface RepairedProject extends RepairMapping { readonly sources: string[]; readonly results: string[] }
/**
 * The recorded projects, one in memory at a time, from chunks that each still
 * have the digest in `chunks`. Every chunk is read by its ID, so no statement
 * is open between two projects and the consumer may write.
 */
function* recordedProjects(database: Database.Database, receipt: RepairReceipt, chunks: readonly string[]): Generator<RepairedProject> {
  const targets = new Set<string>();
  let project: RepairedProject | undefined, sources = 0, results = 0;
  for (const [index, digest] of chunks.entries()) {
    const details = eventDetails(database, receipt.events.first + index, PROJECT_ID_REPAIR_EVENTS.chunk, receipt.at);
    if (!details || sha256(details) !== digest) return refuse("evidence_damaged");
    const chunk = canonical(chunkSchema, decoded(details));
    if (!chunk || chunk.chunk !== index || chunk.plan !== receipt.plan || chunk.receipt !== receipt.receipt) return refuse("evidence_malformed");
    for (const entry of chunk.entries) {
      if (entry[0] === "project") {
        const [, from, to] = entry;
        if (!oldProjectId(from) || !PROJECT_ID_GRAMMAR.test(to) || targets.has(to) || (project && byBytes(project.from, from) >= 0)) return refuse("evidence_malformed");
        if (project) yield project;
        targets.add(to);
        project = { from, to, sources: [], results: [] };
      } else if (!project) return refuse("evidence_malformed");
      else if (entry[0] === "source") {
        const previous = project.sources.at(-1);
        if (project.results.length > 0 || !storableId(entry[1]) || (previous !== undefined && byBytes(previous, entry[1]) >= 0)) return refuse("evidence_malformed");
        project.sources.push(entry[1]);
        sources++;
      } else {
        const previous = project.results.at(-1);
        if (previous !== undefined && previous >= entry[1]) return refuse("evidence_malformed");
        project.results.push(entry[1]);
        results++;
      }
    }
  }
  if (targets.size !== receipt.mappings || sources !== receipt.sources || results !== receipt.results) return refuse("evidence_malformed");
  if (project) yield project;
}

/** Every distinct source ID of a project's import batches, of any status, and of its source rows, in byte order. */
function* projectSources(database: Database.Database, projectId: string): Generator<string> {
  const source = `SELECT typeof(source_id) AS type,${idBytes("source_id")} AS id`;
  for (const [type, id] of database.prepare(`SELECT type,id FROM (${source} FROM knowledge_import_batches WHERE target_project_id=? UNION ${source} FROM knowledge_import_sources WHERE project_id=?) ORDER BY id`)
    .raw().iterate(projectId, projectId) as IterableIterator<unknown[]>) yield storedSourceId(type, id) ?? refuse("source_unreadable");
}

/**
 * The columns a recorded result is made of: the whole batch row but its
 * target, the one column the repair rewrites. A published row never changes
 * in them, and step 56 copies them as they are.
 */
const RESULT_COLUMNS = ["id", "plan_id", "plan_hash", "source_id", "source_repository", "source_commit", "target_project_name", "expected_target_revision", "actor_principal_id",
  "authentication_method", "status", "cursor", "total_items", "created_at", "updated_at", "published_at", "error"] as const;
interface PublishedImport { readonly rowid: bigint; readonly digest: string }
/** Adds one cell of a published batch to its digest: storage class, length and exact bytes. `bytes` is null for a cell above {@link RESULT_CELL_BYTES}, which is read in slices. */
function hashCell(database: Database.Database, hash: Hash, rowid: bigint, column: string, [type, size, bytes]: readonly unknown[]): void {
  if (type === "null" || size === 0n) { hash.update(`${String(type)}:0:`); return; }
  if (Buffer.isBuffer(bytes)) { hash.update(`${String(type)}:${bytes.length}:`).update(bytes); return; }
  // Only text and BLOBs can be this large; anything else here is not what was stored, and must not get a digest.
  if (typeof size !== "bigint" || size <= RESULT_CELL_BYTES || (type !== "text" && type !== "blob")) return refuse("result_unreadable");
  const length = Number(size), slice = database.prepare(`SELECT substr(CAST(${column} AS BLOB),?,${RESULT_SLICE_BYTES}) FROM knowledge_import_batches WHERE rowid=?`).pluck();
  hash.update(`${type}:${length}:`);
  for (let at = 0; at < length; at += RESULT_SLICE_BYTES) {
    const part = slice.get(at + 1, rowid);
    if (!Buffer.isBuffer(part) || part.length !== Math.min(RESULT_SLICE_BYTES, length - at)) return refuse("result_unreadable");
    hash.update(part);
  }
}
/**
 * Every published batch of a project, oldest first, with the digest of its
 * result: each column's storage class, length and bytes. With `recorded`, a
 * batch of another readable source is left out: it is none of the results at
 * the repair, whose sources are all recorded.
 *
 * No release bounded a typed batch ID, so no size is refused. At most
 * {@link RESULT_CELL_BYTES} of each cell come with the row and one slice of a
 * larger one at a time; SQLite itself still loads the cell it slices.
 */
function* publishedImports(database: Database.Database, projectId: string, recorded?: ReadonlySet<string>): Generator<PublishedImport> {
  const cells = RESULT_COLUMNS.map(column => `typeof(${column}),octet_length(${column}),CASE WHEN octet_length(${column})<=${RESULT_CELL_BYTES} THEN CAST(${column} AS BLOB) END`).join(",");
  for (const [rowid, type, id, ...values] of database.prepare(`SELECT rowid,typeof(source_id),${idBytes("source_id")},${cells}
    FROM knowledge_import_batches WHERE target_project_id=? AND status='published' ORDER BY created_at,id,rowid`).raw().safeIntegers(true).iterate(projectId) as IterableIterator<[bigint, ...unknown[]]>) {
    const sourceId = storedSourceId(type, id);
    if (recorded && sourceId !== null && !recorded.has(sourceId)) continue;
    const hash = createHash("sha256").update("worktree-control import result 1\n");
    for (const [index, column] of RESULT_COLUMNS.entries()) hashCell(database, hash, rowid, column, values.slice(index * 3, index * 3 + 3));
    yield { rowid, digest: hash.digest("hex") };
  }
}

/** Refuses a source row of one of these projects whose batch is of another project or source, and one of another project whose batch is of one of these. */
function assertImportLinks(database: Database.Database, projects: ReadonlySet<string>): void {
  for (const ids of database.prepare(`SELECT ${idBytes("source.project_id")},${idBytes("batch.target_project_id")} FROM knowledge_import_sources source JOIN knowledge_import_batches batch ON batch.id=source.batch_id
    WHERE source.project_id<>batch.target_project_id OR source.source_id<>batch.source_id`).raw().iterate() as IterableIterator<unknown[]>) {
    if (ids.some(bytes => { const id = decoded(bytes); return id !== null && projects.has(id); })) refuse("import_link_conflict");
  }
}

/** Whether a project, an import batch, a source row or an import origin names this ID. */
function idInUse(database: Database.Database, id: string, state: DatabaseState): boolean {
  return ["SELECT 1 FROM knowledge_projects WHERE id=?", "SELECT 1 FROM knowledge_import_batches WHERE target_project_id=? LIMIT 1", "SELECT 1 FROM knowledge_import_sources WHERE project_id=? LIMIT 1",
    ...(state.origins ? ["SELECT 1 FROM knowledge_import_origins WHERE project_id=? LIMIT 1"] : [])].some(sql => database.prepare(sql).get(id) !== undefined);
}

/**
 * Compares one recorded project with the current rows and returns how many of
 * its source pairs have no import origin yet. Sources and results that came
 * after the repair are allowed, except a second published import of a
 * recorded source: its records would derive from another project ID.
 */
function assertProject(database: Database.Database, project: RepairedProject, state: DatabaseState): number {
  const { from, to } = project;
  if (idInUse(database, from, state)) refuse("old_id_present");
  if (!database.prepare("SELECT 1 FROM knowledge_projects WHERE id=?").get(to)) refuse("project_missing");

  const sources = new Set(project.sources), results = new Set(project.results);
  let present = 0, unchanged = 0, conflict = false;
  for (const source of projectSources(database, to)) if (sources.has(source)) present++;
  if (present !== sources.size) refuse("sources_changed");
  for (const { digest } of publishedImports(database, to, sources)) {
    if (results.has(digest)) unchanged++;
    else conflict = true;
  }
  if (unchanged !== results.size) refuse("results_changed");
  if (conflict) refuse("import_conflict");

  if (sources.size === 0 || !state.origins) return sources.size;
  // A project has one old ID for all its sources, so an origin of any source with another one contradicts the evidence.
  if (database.prepare("SELECT 1 FROM knowledge_import_origins WHERE project_id=? AND derivation_project_id<>? LIMIT 1").get(to, from)) refuse("origin_conflict");
  const origin = database.prepare("SELECT 1 FROM knowledge_import_origins WHERE project_id=? AND source_id=?");
  return project.sources.filter(source => !origin.get(to, source)).length;
}

/** What the iterators need of evidence this module verified; nothing else can put an entry here. */
const verified = new WeakMap<VerifiedRepairEvidence, { readonly database: Database.Database; readonly chunks: readonly string[] }>();

function examine(database: Database.Database): { readonly state: "absent" } | VerifiedRepairEvidence {
  const receipt = storedReceipt(database), events = repairEvents(database);
  if (!receipt) return events.count === 0 ? { state: "absent" } : refuse("receipt_missing");
  const state = databaseState(database);
  if (receipt.installation !== state.installation) refuse("receipt_foreign");
  if (receipt.schema > state.schema) refuse("receipt_schema");
  // The range holds exactly the repair's events, and there is none outside it.
  if (events.first !== receipt.events.first || events.last !== receipt.events.last || events.count !== receipt.events.last - receipt.events.first + 1) refuse("events_mismatch");
  if (!appliedEventMatches(database, receipt)) refuse("applied_event_mismatch");
  const chunks = chunkDigests(database, receipt), targets = new Set<string>();
  let missingOrigins = 0;
  for (const project of recordedProjects(database, receipt, chunks)) {
    targets.add(project.to);
    missingOrigins += assertProject(database, project, state);
  }
  assertImportLinks(database, targets);
  if (inspectProjectIds(database).count > 0) refuse("invalid_ids_remain");
  // Only the upgrade writes origins, before it completes the marker.
  if (missingOrigins > 0 && state.marker === "complete") refuse("origins_missing");
  const evidence: VerifiedRepairEvidence = Object.freeze({ state: "verified", receipt, missingOrigins });
  verified.set(evidence, { database, chunks });
  return evidence;
}

/**
 * Read-only, at any schema from 49 on. `absent` means neither a receipt nor a
 * repair event exists; `verified` means the receipt, its events, the digest
 * and the current rows all agree; every other combination is `refused`, a
 * part that is missing included.
 *
 * An exact retry of a repair is `verified` with `receipt.plan` equal to the
 * plan hash the operator names. The caller checks the fence first and owns the
 * database, so that no other connection writes between the statements.
 */
export function readRepairEvidence(database: Database.Database): RepairEvidence {
  try { return examine(database); } catch (error) {
    if (error instanceof RepairEvidenceError) return { state: "refused", reason: error.reason };
    throw error;
  }
}

/**
 * True only when the transaction of the run `receipt` committed: its receipt
 * row and its applied event, the last one, are both there. For reporting an
 * uncertain outcome; it verifies neither the entries nor the current rows.
 */
export function repairCommitted(database: Database.Database, receipt: string): boolean {
  try {
    const stored = storedReceipt(database);
    return stored !== null && stored.receipt === receipt && appliedEventMatches(database, stored);
  } catch (error) {
    if (error instanceof RepairEvidenceError) return false;
    throw error;
  }
}

function* verifiedProjects(database: Database.Database, evidence: VerifiedRepairEvidence): Generator<RepairedProject> {
  const known = verified.get(evidence);
  if (!known || known.database !== database) return refuse("evidence_unverified");
  yield* recordedProjects(database, evidence.receipt, known.chunks);
}
/**
 * The mappings in byte order of `from`, each with the number of imports that
 * were published at the repair. Like {@link repairSources} it holds no open
 * statement between two values, so the consumer may write, and it throws a
 * {@link RepairEvidenceError} when a chunk changed after the verification.
 */
export function* repairMappings(database: Database.Database, evidence: VerifiedRepairEvidence): Generator<RepairMapping & { readonly completedImports: number }> {
  for (const { from, to, results } of verifiedProjects(database, evidence)) yield { from, to, completedImports: results.length };
}
/** The recorded source pairs: one import origin each for the upgrade's act, `to` and `sourceId` with the derivation `from`. */
export function* repairSources(database: Database.Database, evidence: VerifiedRepairEvidence): Generator<RepairMapping & { readonly sourceId: string }> {
  for (const { from, to, sources } of verifiedProjects(database, evidence)) for (const sourceId of sources) yield { from, to, sourceId };
}
/**
 * The import batches that were published at the repair, by `rowid`, grouped by
 * mapping and oldest first. A batch published later is never among them, and
 * a recorded one that changed or is gone is refused. The rowid is valid only
 * under the same ownership: a caller that lists a page reads each row itself.
 */
export function* repairResults(database: Database.Database, evidence: VerifiedRepairEvidence): Generator<RepairMapping & { readonly rowid: bigint }> {
  for (const { from, to, sources, results } of verifiedProjects(database, evidence)) {
    const recorded = new Set(results), rows: bigint[] = [];
    for (const { digest, rowid } of publishedImports(database, to, new Set(sources))) if (recorded.has(digest)) rows.push(rowid);
    if (rows.length !== recorded.size) return refuse("results_changed");
    for (const rowid of rows) yield { from, to, rowid };
  }
}

/** Refuses anything but 1 to {@link PROJECT_ID_REPAIR_LIMITS}.mappings mappings in strict byte order of `from`, each from an ID outside the grammar to a distinct one inside it. */
function assertMappings(mappings: readonly RepairMapping[]): void {
  if (mappings.length === 0) refuse("mappings_invalid");
  if (mappings.length > PROJECT_ID_REPAIR_LIMITS.mappings) refuse("evidence_bounds");
  const targets = new Set<string>();
  let previous: string | undefined;
  for (const { from, to } of mappings) {
    if (!oldProjectId(from) || typeof to !== "string" || !PROJECT_ID_GRAMMAR.test(to) || targets.has(to) || (previous !== undefined && byBytes(previous, from) >= 0)) refuse("mappings_invalid");
    targets.add(to);
    previous = from;
  }
}

/** The database's state, once it is one the repair may change and holds no evidence, not even a part of it. */
function assertUnrepaired(database: Database.Database): DatabaseState {
  const state = databaseState(database);
  if (state.schema !== SECURITY_FENCE_SCHEMA_VERSION && !(state.schema === SUPPORTED_SCHEMA_VERSION && state.marker === "pending")) refuse("state_unsupported");
  if (database.prepare("SELECT 1 FROM controller_settings WHERE key=?").get(PROJECT_ID_REPAIR_SETTING) || repairEvents(database).count > 0) refuse("evidence_present");
  return state;
}

interface Totals { sources: number; results: number }
/**
 * The entries of one mapping, in the order they are stored. `id` is the ID its
 * rows name now: `from` before the rewrite, `to` after it. The list is
 * complete before the caller writes: a connection takes no write while it
 * iterates. `totals` counts over all mappings and stops at the bounds.
 */
function projectEntries(database: Database.Database, { from, to }: RepairMapping, id: string, state: DatabaseState, totals: Totals, digests: Iterable<string>): Entry[] {
  if (state.origins && database.prepare("SELECT 1 FROM knowledge_import_origins WHERE project_id=? LIMIT 1").get(id)) refuse("origin_conflict");
  const entries: Entry[] = [["project", from, to]], results: string[] = [];
  for (const source of projectSources(database, id)) { if (++totals.sources > PROJECT_ID_REPAIR_LIMITS.sources) refuse("evidence_bounds"); entries.push(["source", source]); }
  for (const digest of digests) { if (++totals.results > PROJECT_ID_REPAIR_LIMITS.results) refuse("evidence_bounds"); results.push(digest); }
  for (const digest of results.sort()) entries.push(["result", digest]);
  return entries;
}
/** Packs entries into chunks within the bounds and hands each to `emit`. `finish` closes the last one and returns their number. */
function chunkPacker(emit: (entries: readonly Entry[], chunk: number) => void): { add(entry: Entry): void; finish(): number } {
  let entries: Entry[] = [], bytes = 0, chunks = 0;
  const flush = () => {
    if (entries.length === 0) return;
    if (chunks === PROJECT_ID_REPAIR_LIMITS.chunks) refuse("evidence_bounds");
    emit(entries, chunks++);
    entries = [];
    bytes = 0;
  };
  return {
    add(entry) {
      const size = Buffer.byteLength(canonicalJson(entry), "utf8") + 1;
      if (entries.length === PROJECT_ID_REPAIR_LIMITS.chunkEntries || bytes + size > PROJECT_ID_REPAIR_LIMITS.chunkBytes - CHUNK_ENVELOPE_BYTES) flush();
      entries.push(entry);
      bytes += size;
    },
    finish() { flush(); return chunks; },
  };
}

/** What the evidence of a repair will hold: the counts of its receipt and the number of its chunks. */
export interface RepairEvidenceCapacity { readonly mappings: number; readonly sources: number; readonly results: number; readonly chunks: number }
/** Every result entry has the size of this one. */
const ANY_DIGEST = "0".repeat(64);
function* unhashedResults(database: Database.Database, projectId: string): Generator<string> {
  const published = database.prepare("SELECT count(*) FROM knowledge_import_batches WHERE target_project_id=? AND status='published'").pluck().get(projectId) as number;
  for (let index = 0; index < published; index++) yield ANY_DIGEST;
}
/**
 * Read-only, on the source before the rewrite, whose rows still name each
 * `from`: refuses with a {@link RepairEvidenceError} what
 * {@link writeRepairEvidence} would refuse after a rewrite that changes only
 * those IDs, so that no plan is approved for it. That is a mapping or a state
 * the writer does not take, evidence that is already there, a new ID in use,
 * an ID without a mapping, unreadable or contradictory import sources, and a
 * repair beyond the bounds. The entries are collected and packed as the writer
 * does it; only the results are counted instead of hashed.
 */
export function inspectRepairEvidenceCapacity(database: Database.Database, mappings: readonly RepairMapping[]): RepairEvidenceCapacity {
  assertMappings(mappings);
  const state = assertUnrepaired(database), totals: Totals = { sources: 0, results: 0 }, packer = chunkPacker(() => {});
  for (const mapping of mappings) {
    if (idInUse(database, mapping.to, state)) refuse("new_id_present");
    if (!database.prepare("SELECT 1 FROM knowledge_projects WHERE id=?").get(mapping.from)) refuse("project_missing");
    for (const entry of projectEntries(database, mapping, mapping.from, state, totals, unhashedResults(database, mapping.from))) packer.add(entry);
  }
  const chunks = packer.finish();
  assertImportLinks(database, new Set(mappings.map(({ from }) => from)));
  // Every `from` is a stored project outside the grammar, so any more of them have no mapping.
  if (inspectProjectIds(database).count !== mappings.length) refuse("invalid_ids_remain");
  return { mappings: mappings.length, ...totals, chunks };
}

/** The digests of the results a project has now. */
function* resultDigests(database: Database.Database, projectId: string): Generator<string> {
  for (const { digest } of publishedImports(database, projectId)) yield digest;
}
/**
 * Writes the evidence as the last act of the repair's own open transaction,
 * after every ID is rewritten, and returns it verified. It derives the source
 * pairs and the results itself from the rows that now name each `to`, so the
 * caller must have proven before the rewrite that no row named it. Allowed at
 * the released schema 49 and at the supported schema with a pending marker.
 * It writes no import origin: that is the upgrade's act.
 *
 * Any refusal throws a {@link RepairEvidenceError}. Some of the evidence may
 * be written by then, so the caller must let the transaction roll back.
 */
export function writeRepairEvidence(database: Database.Database, context: RepairEvidenceContext, mappings: readonly RepairMapping[]): VerifiedRepairEvidence {
  if (!database.inTransaction) refuse("transaction_required");
  const parsed = contextSchema.safeParse(context);
  if (!parsed.success) return refuse("context_invalid");
  assertMappings(mappings);
  const { plan, receipt, at } = parsed.data, state = assertUnrepaired(database);

  const insert = database.prepare("INSERT INTO controller_audit_events(event_type,actor,details_json,created_at) VALUES(?,?,?,?)");
  let first = 0, last = 0;
  const append = (type: string, details: string) => {
    const id = Number(insert.run(type, ACTOR, details, at).lastInsertRowid);
    if (first === 0) first = id;
    else if (id !== last + 1) refuse("events_not_contiguous");
    last = id;
  };
  const chunks: string[] = [], totals: Totals = { sources: 0, results: 0 };
  const packer = chunkPacker((entries, chunk) => {
    const details = canonicalJson({ format: 1, plan, receipt, chunk, entries });
    append(PROJECT_ID_REPAIR_EVENTS.chunk, details);
    chunks.push(sha256(details));
  });
  for (const mapping of mappings) for (const entry of projectEntries(database, mapping, mapping.to, state, totals, resultDigests(database, mapping.to))) packer.add(entry);
  packer.finish();
  const stored: RepairReceipt = {
    format: 1, plan, receipt, installation: state.installation, schema: state.schema, mappings: mappings.length, ...totals,
    // The applied event follows the last chunk; `append` refuses any other ID.
    events: { first, last: last + 1 }, digest: evidenceDigest(chunks), at,
  };
  append(PROJECT_ID_REPAIR_EVENTS.applied, appliedDetails(stored));
  database.prepare("INSERT INTO controller_settings(key,value_json,updated_at) VALUES(?,?,?)").run(PROJECT_ID_REPAIR_SETTING, canonicalJson(stored), at);
  // Read back as every later reader does, so no evidence commits that a retry or the upgrade would refuse.
  const evidence = examine(database);
  return evidence.state === "verified" ? evidence : refuse("receipt_missing");
}
