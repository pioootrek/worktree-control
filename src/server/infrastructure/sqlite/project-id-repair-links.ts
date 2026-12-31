import type Database from "better-sqlite3";
import { parseStrictProviderJson } from "../../modules/authentication";
import { SECURITY_FENCE_SCHEMA_VERSION } from "./migration-registry";
import { OPERATION_IDEMPOTENCY_RECORD_BYTES } from "./operation-idempotency-migration";
import { inventoryDifference, positionName, PROJECT_ID_REPAIR_SCHEMAS, projectIdPositions, type ProjectIdPosition } from "./project-id-repair-links-inventory";
import { PROJECT_ID_GRAMMAR } from "./upgrade-project-ids";
import { readUpgradeMarker } from "./upgrade-state";

/**
 * The SQLite part of the offline repair of Knowledge project IDs outside the
 * contract grammar: a read-only inspection of an operator's mapping against
 * every place that names a project, and the rewrite of those places in the
 * caller's transaction. It opens nothing, writes no receipt, audit event or
 * import origin, and never touches the fence or the upgrade marker.
 *
 * Old IDs are exact. Released versions stored any 1 to 160 UTF-16 units, so
 * white space, U+FEFF and U+0000 are characters of an ID. Values are compared
 * by their stored bytes, never through SQLite's text functions, which stop at
 * U+0000, and never after a decoding that could make two IDs equal.
 *
 * What stays as it is: the project's name, status, revision and times, every
 * record ID (also those derived from the old project ID), batch IDs, authors,
 * and the history counted in {@link ProjectIdLinkMapping.retained}.
 */

/** One project: its exact stored ID and its new one. */
export interface ProjectIdMapping { readonly from: string; readonly to: string }

/**
 * Why the repair refuses. Each is found before the first write, except
 * `verification_failed`; the caller rolls the transaction back on any of them.
 * - `schema_unsupported`: the schema is neither the released one nor the supported version, or not the one the caller named.
 * - `state_unsupported`: the supported version without a pending upgrade; a completed one is never repaired.
 * - `inventory_mismatch`: the database has a table or column the inventory does not classify, or lacks one.
 * - `transaction_required`: the rewrite runs outside a transaction or with foreign keys enforced.
 * - `mapping_invalid`: an entry is malformed, repeats an ID, is out of byte order, or names an old ID that conforms or a new one that does not.
 * - `mapping_incomplete`: a stored ID outside the grammar has no entry. There is no partial repair.
 * - `mapping_unknown`: an old ID names no stored project.
 * - `project_id_unreadable`: a stored project ID no release could write (not text, not UTF-8, or not 1 to 160 UTF-16 units).
 * - `target_in_use`: a new ID already names a project, registration, remote identity or any reference, also one inside the JSON of a current record.
 * - `reference_refused`: an old ID stands where only the new authorization writes.
 * - `reference_unreadable`: an old or new ID stands in a reference as another storage class than text.
 * - `json_unreadable`: JSON that must be checked for a project ID is not valid or larger than a release could store, or, where only the new
 *   authorization writes, repeats a key or holds a reference of no known form, so that it could name a project the check does not see.
 * - `import_source_unreadable`: a source ID of an affected import is not one a release could write.
 * - `verification_failed`: the database after the rewrite is not what the inspection promised.
 */
export type ProjectIdLinkRefusal =
  | "schema_unsupported" | "state_unsupported" | "inventory_mismatch" | "transaction_required"
  | "mapping_invalid" | "mapping_incomplete" | "mapping_unknown" | "project_id_unreadable" | "target_in_use"
  | "reference_refused" | "reference_unreadable" | "json_unreadable" | "import_source_unreadable" | "verification_failed";

/** A refusal in fixed words. It holds no stored text: `position` is a `table.column` of the inventory and `mapping` an index of the caller's array. */
export class ProjectIdLinkError extends Error {
  constructor(readonly code: ProjectIdLinkRefusal, readonly position: string | null = null, readonly mapping: number | null = null) {
    super(`Project ID repair refused: ${code}${position === null ? "" : ` (${position})`}.`);
    this.name = "ProjectIdLinkError";
  }
}

export interface ProjectIdLinkMapping extends ProjectIdMapping {
  readonly status: "active" | "archived";
  /** Rows that name the project and are rewritten, by `table.column`; a column without one is left out. */
  readonly rows: Readonly<Record<string, number>>;
  /** Import batches of the project by state. `published` counts the completed imports of earlier releases. */
  readonly importBatches: Readonly<Record<"staging" | "published" | "failed", number>>;
  /** Distinct source IDs over those batches and the stored source records. */
  readonly importSources: number;
  /** Rows of history that keep naming the old ID, by `table.column`; a column without one is left out. */
  readonly retained: Readonly<Record<string, number>>;
}
/** Counts in a fixed order, equal for equal data, so a plan can carry them and compare them again. */
export interface ProjectIdLinkReport {
  readonly schema: number;
  /** In the order of the mappings given. */
  readonly mappings: readonly ProjectIdLinkMapping[];
  /** Import batches whose target is outside the grammar and names no project. They stay: no new project can take such an ID. */
  readonly unresolvedImportBatches: number;
}

/** What every release allowed for a project or source ID, and the most UTF-8 bytes of it (three for each unit; a pair of units takes four). */
const ID_UNITS = 160, ID_BYTES = ID_UNITS * 3;
/** Rows that one step of {@link grouped} returns, each with at most two IDs. */
const STEP_ROWS = 256;
/**
 * Rows of JSON read by one statement, and the largest value read with its page. The fence checks each statement and each step
 * of an iterator, so rows are read in pages; a larger value is read alone when its row is reached.
 */
const PAGE_ROWS = 100, PAGE_VALUE_BYTES = 64 * 1024;
/** The largest JSON of any other record: what a project transfer carries (`MAX_TRANSFER_DATA_BYTES`), the widest writer of every release. */
const DOCUMENT_BYTES = 64 * 1024 * 1024;
/** The nesting the operations store accepts (`MAX_RELEASE_DEPTH`). An origin of a test run is flatter. */
const RECORD_DEPTH = 32;
/** The names under which stored JSON holds a Knowledge project ID. */
const PROJECT_KEYS: ReadonlySet<string> = new Set(["projectId", "knowledgeProjectId"]);

const refuse = (code: ProjectIdLinkRefusal, position: ProjectIdPosition | null = null, mapping: number | null = null): never => {
  throw new ProjectIdLinkError(code, position && positionName(position), mapping);
};

const strictUtf8 = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
/** The text of these stored bytes, or null when they are not valid UTF-8. A leading U+FEFF is kept. */
function decoded(bytes: Buffer): string | null {
  try { return strictUtf8.decode(bytes); } catch { return null; }
}
/** An ID a release could have stored, or null. */
function storedId(type: unknown, bytes: unknown): string | null {
  if (type !== "text" || !Buffer.isBuffer(bytes) || bytes.length > ID_BYTES) return null;
  const id = decoded(bytes);
  return id !== null && id.length >= 1 && id.length <= ID_UNITS ? id : null;
}

type Side = "from" | "to";
interface Named { readonly side: Side; readonly at: number }
/** The IDs of a mapping by their bytes. No ID is on both sides: an old one is outside the grammar, a new one inside. */
class MappedIds {
  readonly #named = new Map<string, Named>();
  constructor(readonly mappings: readonly ProjectIdMapping[]) {
    mappings.forEach(({ from, to }, at) => { this.#named.set(MappedIds.key(Buffer.from(from, "utf8")), { side: "from", at }); this.#named.set(MappedIds.key(Buffer.from(to, "utf8")), { side: "to", at }); });
  }
  /** One character for each byte, so equal keys are equal bytes. */
  private static key(bytes: Buffer): string { return bytes.toString("latin1"); }
  ofBytes(bytes: Buffer): Named | undefined { return this.#named.get(MappedIds.key(bytes)); }
  /** A string from parsed JSON. An unpaired surrogate is no stored ID, and must not become the U+FFFD of one. */
  ofText(text: string): Named | undefined {
    if (text.length > ID_UNITS) return undefined;
    const bytes = Buffer.from(text, "utf8");
    return decoded(bytes) === text ? this.ofBytes(bytes) : undefined;
  }
}

/** The mapping, checked by itself and copied, so later checks and writes use the same values. */
function checkedMapping(input: readonly ProjectIdMapping[]): MappedIds {
  if (!Array.isArray(input) || input.length === 0) return refuse("mapping_invalid");
  const targets = new Set<string>(), mappings: ProjectIdMapping[] = [];
  let previous: Buffer | null = null;
  for (const [at, entry] of (input as readonly ProjectIdMapping[]).entries()) {
    const { from, to } = (entry ?? {}) as Partial<ProjectIdMapping>;
    if (typeof from !== "string" || typeof to !== "string" || from.length < 1 || from.length > ID_UNITS) return refuse("mapping_invalid", null, at);
    const bytes = Buffer.from(from, "utf8");
    if (decoded(bytes) !== from || PROJECT_ID_GRAMMAR.test(from) || !PROJECT_ID_GRAMMAR.test(to) || targets.has(to)
      || (previous !== null && Buffer.compare(previous, bytes) >= 0)) return refuse("mapping_invalid", null, at);
    previous = bytes;
    targets.add(to);
    mappings.push(Object.freeze({ from, to }));
  }
  return new MappedIds(Object.freeze(mappings));
}

/** Refuses every database but the released schema 49 and the supported version with a pending upgrade, each with exactly the inventory's columns. */
function assertSupported(database: Database.Database, schema: number): void {
  if (!PROJECT_ID_REPAIR_SCHEMAS.includes(schema) || database.prepare("SELECT max(version) FROM schema_migrations").pluck().get() !== schema) refuse("schema_unsupported");
  const difference = inventoryDifference(database, schema);
  if (difference.unknown.length > 0 || difference.missing.length > 0) refuse("inventory_mismatch");
  // The released schema has no marker: the state of its fence is the caller's check.
  if (schema !== SECURITY_FENCE_SCHEMA_VERSION && readUpgradeMarker(database, schema).marker !== "pending") refuse("state_unsupported");
}

/** Whether a column holds no more bytes than an ID can have. SQLite answers from the row's header, without reading the value. */
const fits = (column: string) => `octet_length(${column})<=${ID_BYTES}`;
/** The value of such a column, or NULL. */
const bounded = (column: string) => `CASE WHEN ${fits(column)} THEN ${column} END`;
const unhex = (hex: string): Buffer => Buffer.from(hex, "hex");

/**
 * The rows of the query `rows` in the order of `order`, each as its `fields`.
 * The connection cannot write while they are read.
 *
 * The query runs once. The fence checks each step of an iterator, so a step
 * returns {@link STEP_ROWS} rows as one text: every field is hexadecimal, a
 * number or a name without `:` and `,`. No column of `rows` may hold more than
 * {@link ID_BYTES}, which also bounds what SQLite sorts.
 */
function* grouped<Fields extends string[]>(database: Database.Database, fields: readonly string[], order: string, rows: string): Generator<Fields> {
  const steps = database.prepare(`SELECT group_concat(${fields.join("||':'||")},',' ORDER BY place) FROM (SELECT *,row_number() OVER (ORDER BY ${order}) AS place FROM (${rows}))
    GROUP BY (place-1)/${STEP_ROWS} ORDER BY (place-1)/${STEP_ROWS}`).pluck();
  for (const step of steps.iterate() as IterableIterator<string>) for (const row of step.split(",")) yield row.split(":") as Fields;
}

type Status = ProjectIdLinkMapping["status"];
interface StoredProjects { readonly total: number; readonly from: ReadonlyMap<number, Status>; readonly to: ReadonlyMap<number, Status> }
/** Every stored project ID against the mapping. Refuses an unreadable ID, which comes first when it is too long, and one outside the grammar without an entry. */
function storedProjects(database: Database.Database, ids: MappedIds): StoredProjects {
  const found = { from: new Map<number, Status>(), to: new Map<number, Status>() };
  let total = 0;
  // The table's CHECK allows no other status; a plan refuses the empty one.
  for (const [type, value, status] of grouped<[type: string, value: string, status: string]>(database, ["typeof(value)", "hex(value)", "status"], "value",
    `SELECT ${bounded("id")} AS value,CASE WHEN status IN ('active','archived') THEN status ELSE '' END AS status FROM knowledge_projects`)) {
    total++;
    const bytes = unhex(value), id = storedId(type, bytes);
    if (id === null) return refuse("project_id_unreadable");
    const named = ids.ofBytes(bytes);
    if (named) found[named.side].set(named.at, status as Status);
    else if (!PROJECT_ID_GRAMMAR.test(id)) return refuse("mapping_incomplete");
  }
  return { total, ...found };
}

/** What a position holds: rows for each mapping and side, all rows with a value, and the number of distinct values, of which each value too long for an ID counts as one. */
interface Tally { readonly from: Map<number, number>; readonly to: Map<number, number>; rows: number; values: number }
const count = (counts: Map<number, number>, at: number, rows = 1) => { counts.set(at, (counts.get(at) ?? 0) + rows); };

/** A column whose whole value is an ID, in one pass whatever the number of mappings. A longer value names no mapped project: it is counted, and never cut to an ID. */
function tallyColumn(database: Database.Database, ids: MappedIds, position: ProjectIdPosition): Tally {
  const { table, column, where } = position, held = `${column} IS NOT NULL${where ? ` AND ${where}` : ""}`;
  const longer = database.prepare(`SELECT count(*) FROM ${table} WHERE ${held} AND NOT ${fits(column)}`).pluck().get() as number;
  const tally: Tally = { from: new Map(), to: new Map(), rows: longer, values: longer };
  // Values are grouped under BINARY, which compares storage class and every byte.
  for (const [type, value, rows] of grouped<[type: string, value: string, rows: string]>(database, ["typeof(value)", "hex(value)", "total"], "value",
    `SELECT ${column} AS value,count(*) AS total FROM ${table} WHERE ${held} AND ${fits(column)} GROUP BY ${column}`)) {
    const total = Number(rows), named = ids.ofBytes(unhex(value));
    tally.rows += total;
    tally.values++;
    if (!named) continue;
    if (type !== "text") refuse("reference_unreadable", position, named.at);
    count(tally[named.side], named.at, total);
  }
  return tally;
}

/** `row` is the rowid, null in a table without one. `bytes` is null for a value over the bound of its position (`oversized`), which is never read. */
interface JsonRow { row: bigint | null; project: unknown; type: string; bytes: unknown; oversized: boolean }
/** The non-null values of a JSON column by row, a page at a time. `project` is 1n for a history row of a project's own record. */
function* jsonRows(database: Database.Database, { table, column, disposition }: ProjectIdPosition): Generator<JsonRow> {
  const bound = disposition === "refused_json" ? OPERATION_IDEMPOTENCY_RECORD_BYTES : DOCUMENT_BYTES;
  // A value that is left out here never becomes a JavaScript value.
  const select = (row: string, most: number) => `SELECT ${row} AS row,${table === "knowledge_history" ? "record_kind='project'" : "NULL"} AS project,typeof(${column}) AS type,octet_length(${column}) AS size,
    CASE WHEN octet_length(${column})<=${most} THEN CAST(${column} AS BLOB) END AS bytes FROM ${table} WHERE ${column} IS NOT NULL`;
  type Page = Array<Omit<JsonRow, "oversized"> & { size: bigint }>;
  if (table === "test_run_origins") {
    // Without a rowid its key would mark a page, and nothing bounds that key. One cursor in key order reads the table once and leaves the key out.
    for (const { size, ...row } of database.prepare(`${select("NULL", bound)} ORDER BY run_id`).safeIntegers(true).iterate() as Iterable<Page[number]>) yield { ...row, oversized: Number(size) > bound };
    return;
  }
  const page = (first: boolean) => database.prepare(`${select("rowid", PAGE_VALUE_BYTES)}${first ? "" : " AND rowid>?"}${disposition === "counted" ? ` AND instr(${column},'rojectId')>0` : ""}
    ORDER BY rowid LIMIT ${PAGE_ROWS}`).safeIntegers(true);
  const next = page(false), alone = database.prepare(`SELECT CAST(${column} AS BLOB) FROM ${table} WHERE rowid=?`).pluck();
  let rows = page(true).all() as Page;
  while (rows.length > 0) {
    for (const { size, bytes, ...row } of rows) {
      const oversized = Number(size) > bound;
      yield { ...row, oversized, bytes: oversized ? null : bytes ?? alone.get(row.row) };
    }
    rows = rows.length < PAGE_ROWS ? [] : next.all(rows.at(-1)!.row) as Page;
  }
}
/** The text and value of stored JSON, or null when it is not read, or neither text in UTF-8 nor JSON. `strict` also refuses a repeated key and deep nesting. */
function parsedJson({ type, bytes }: JsonRow, strict = false): { text: string; value: unknown } | null {
  const text = type === "text" && Buffer.isBuffer(bytes) ? decoded(bytes) : null;
  if (text === null) return null;
  try {
    return { text, value: strict ? parseStrictProviderJson(text, { maxDepth: RECORD_DEPTH, maxFields: OPERATION_IDEMPOTENCY_RECORD_BYTES }) : JSON.parse(text) as unknown };
  } catch { return null; }
}
/** The index after the string that starts at `at` in valid JSON. */
function stringEnd(text: string, at: number): number {
  let end = at + 1;
  while (text[end] !== "\"") end += text[end] === "\\" ? 2 : 1;
  return end + 1;
}

/**
 * Every string under {@link PROJECT_KEYS} at any depth of valid JSON. Read from
 * the text: of a key that an object repeats, `JSON.parse` keeps only the last
 * value, and a transfer can bring such JSON into a memory or a task state.
 */
function* projectMembers(text: string): Generator<string> {
  let named = false;
  for (let at = 0; at < text.length; at++) {
    const character = text[at]!;
    if (character === "\"") {
      const end = stringEnd(text, at), string = () => JSON.parse(text.slice(at, end)) as string;
      let next = end;
      while (text[next] === " " || text[next] === "\n" || text[next] === "\r" || text[next] === "\t") next++;
      if (text[next] === ":") named = PROJECT_KEYS.has(string());
      else { if (named) yield string(); named = false; }
      at = end - 1;
    } else if ("{[,]}".includes(character)) named = false;
  }
}

const isRecord = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
/** The project of a Knowledge record reference, `[projectId, kind, recordId]` as JSON in the ID, in any spelling. The record of a project's own history is the project. */
function recordProjects(id: string): string[] | null {
  let address: unknown;
  try { address = JSON.parse(id); } catch { return null; }
  if (!Array.isArray(address) || address.length !== 3 || !address.every(part => typeof part === "string")) return null;
  const [project, kind, record] = address as [string, string, string];
  return kind === "project" ? [project, record] : [project];
}
/** The project of a schedule reference: only the vacant place of a new schedule names one. */
function scheduleProjects(id: string): string[] | null {
  if (id.startsWith("vacant:")) return [id.slice("vacant:".length)];
  return /^(?:schedule|execution):/.test(id) ? [] : null;
}
const noProject = (): string[] => [];
/**
 * The projects that the ID of a stored resource reference names, by its kind:
 * every kind of `resourceKinds` (`modules/operations/requirements.ts`; a test
 * compares them). Null for an ID the kind does not produce.
 */
const REFERENCED_PROJECTS: ReadonlyMap<string, (id: string) => string[] | null> = new Map<string, (id: string) => string[] | null>([
  ["project", id => [id]], ["knowledge_record", recordProjects], ["schedule", scheduleProjects],
  ["registration", noProject], ["claim", noProject], ["project_claim", noProject], ["profile", noProject],
  ["test_run", noProject], ["test_intent", noProject], ["worker_attempt", noProject], ["remote_request", noProject],
]);
/** The columns that hold resolved resources by slot, `{ ref: { kind, id }, projectId, version, relation }`; a removed transition is null. */
const RESOLUTION_COLUMNS: ReadonlySet<string> = new Set(["resources_json", "transitions_json"]);
/** The projects that the references of resolved resources name, or null when one has another form. Their `projectId` is read with every other. */
function resolvedProjects(value: unknown): string[] | null {
  if (!isRecord(value)) return null;
  const projects: string[] = [];
  for (const slot of Object.values(value)) {
    if (slot === null) continue;
    if (!isRecord(slot) || !isRecord(slot.ref) || slot.projectId === undefined) return null;
    const { kind, id } = slot.ref, named = typeof kind === "string" && typeof id === "string" ? REFERENCED_PROJECTS.get(kind)?.(id) : null;
    if (!named) return null;
    projects.push(...named);
  }
  return projects;
}
/** Every key and string of parsed JSON, and those under {@link PROJECT_KEYS}. `projects` is null when such a member is neither text nor null. Not recursive. */
function recordStrings(value: unknown): { strings: string[]; projects: string[] | null } {
  const strings: string[] = [], projects: string[] = [], pending: unknown[] = [value];
  let readable = true;
  while (pending.length > 0) {
    const item = pending.pop();
    if (typeof item === "string") strings.push(item);
    else if (Array.isArray(item)) { for (const element of item) pending.push(element); }
    else if (isRecord(item)) for (const [key, member] of Object.entries(item)) {
      strings.push(key);
      pending.push(member);
      if (!PROJECT_KEYS.has(key) || member === null) continue;
      if (typeof member === "string") projects.push(member); else readable = false;
    }
  }
  return { strings, projects: readable ? projects : null };
}

/**
 * Rows of a JSON column that name a mapped ID, each row once per project.
 *
 * An old ID counts in `refused_json` as any key or string, elsewhere only under
 * a project key. A new one may be an ordinary word, such as a role, an account
 * or a title, so it counts only where the JSON names a project, and never in
 * history (`counted`), which gives no project anything.
 */
function tallyJson(database: Database.Database, ids: MappedIds, position: ProjectIdPosition): Tally {
  const tally: Tally = { from: new Map(), to: new Map(), rows: 0, values: 0 }, { column, disposition } = position;
  for (const row of jsonRows(database, position)) {
    const named = { from: new Set<number>(), to: new Set<number>() };
    const note = (texts: Iterable<string>, side?: Side) => { for (const text of texts) { const found = ids.ofText(text); if (found && (side === undefined || found.side === side)) named[found.side].add(found.at); } };
    if (disposition === "refused_json") {
      const json = parsedJson(row, true) ?? refuse("json_unreadable", position);
      const { strings, projects } = recordStrings(json.value), references = RESOLUTION_COLUMNS.has(column) ? resolvedProjects(json.value) : [];
      note(strings, "from");
      note(projects ?? []);
      note(references ?? []);
      // An old ID is the more useful refusal; without one, a form that could hide a project ID is refused by itself.
      if (named.from.size === 0 && (projects === null || references === null)) refuse("json_unreadable", position);
    } else {
      const json = parsedJson(row);
      if (json === null) {
        // The product shows an unreadable task state as unreadable, and history is not read here: neither names a project to a reader.
        if (row.oversized && disposition === "live_json") refuse("json_unreadable", position);
        continue;
      }
      note(projectMembers(json.text), disposition === "live_json" ? undefined : "from");
    }
    for (const side of ["from", "to"] as const) for (const at of named[side]) count(tally[side], at);
  }
  return tally;
}

interface Span { readonly start: number; readonly end: number; readonly named: Named }
/**
 * Where the top level of a snapshot names a mapped project. A project's own
 * snapshot has its ID as `id`, that of any record as `projectId`; the `id` of a
 * record is the record's. Anything deeper is content. `text` is valid JSON.
 *
 * The rewrite replaces these characters and no other. Parsing and writing the
 * snapshot again would change one that a transfer brought with other spacing,
 * escapes, numbers or repeated keys.
 */
function snapshotSpans(text: string, value: unknown, project: boolean, ids: MappedIds): Span[] {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return [];
  const spans: Span[] = [];
  let depth = 0, key: string | null = null;
  for (let at = 0; at < text.length; at++) {
    const character = text[at];
    if (character === "\"") {
      const end = stringEnd(text, at);
      if (depth === 1) {
        if (key === null) key = JSON.parse(text.slice(at, end)) as string;
        else if (key === "projectId" || (key === "id" && project)) {
          const named = ids.ofText(JSON.parse(text.slice(at, end)) as string);
          if (named) spans.push({ start: at, end, named });
        }
      }
      at = end - 1;
    } else if (character === "{" || character === "[") depth++;
    else if (character === "}" || character === "]") depth--;
    else if (character === "," && depth === 1) key = null;
  }
  return spans;
}
/** The snapshots that name a mapped project, each counted once per project. `rewrite` receives the text with every old ID replaced. */
function tallyHistory(database: Database.Database, ids: MappedIds, position: ProjectIdPosition, rewrite?: (row: bigint, text: string) => void): Tally {
  const tally: Tally = { from: new Map(), to: new Map(), rows: 0, values: 0 };
  for (const row of jsonRows(database, position)) {
    tally.rows++;
    const json = parsedJson(row) ?? refuse("json_unreadable", position);
    const spans = snapshotSpans(json.text, json.value, row.project === 1n, ids);
    for (const side of ["from", "to"] as const) for (const at of new Set(spans.filter(({ named }) => named.side === side).map(({ named }) => named.at))) count(tally[side], at);
    const old = spans.filter(({ named }) => named.side === "from");
    if (!rewrite || old.length === 0) continue;
    let text = "", done = 0;
    for (const { start, end, named } of old) { text += json.text.slice(done, start) + JSON.stringify(ids.mappings[named.at]!.to); done = end; }
    rewrite(row.row!, text + json.text.slice(done));
  }
  return tally;
}

interface Imports { readonly batches: Map<string, number>; readonly sources: Map<number, number>; readonly unresolved: number }
const batchKey = (at: number, status: string) => `${at} ${status}`;
/** The import batches and distinct sources of the mapped projects under their old or their new ID. */
function storedImports(database: Database.Database, ids: MappedIds, side: Side): Imports {
  const batches = new Map<string, number>(), sources = new Map<number, number>(), target = "target_project_id", statuses = ["staging", "published", "failed"] as const;
  // A target too long for an ID is outside the grammar and names no project.
  let unresolved = database.prepare(`SELECT count(*) FROM knowledge_import_batches WHERE (${fits(target)}) IS NOT TRUE`).pluck().get() as number;
  for (const [type, value, total, ...counts] of grouped<[type: string, value: string, total: string, ...counts: string[]]>(database, ["typeof(value)", "hex(value)", "total", ...statuses], "value",
    `SELECT ${target} AS value,count(*) AS total,${statuses.map(status => `count(*) FILTER (WHERE status='${status}') AS ${status}`).join(",")} FROM knowledge_import_batches WHERE ${fits(target)} GROUP BY ${target}`)) {
    const bytes = unhex(value), named = ids.ofBytes(bytes), id = storedId(type, bytes);
    if (named?.side === side) statuses.forEach((status, index) => { if (counts[index] !== "0") batches.set(batchKey(named.at, status), Number(counts[index])); });
    else if (!named && (id === null || !PROJECT_ID_GRAMMAR.test(id))) unresolved += Number(total);
  }
  // A source ID too long to store is NULL here, so it is refused like every other unreadable one. A longer project ID is none of the mapped.
  const pairs = (table: string, project: string) => `SELECT ${project} AS project,${bounded("source_id")} AS source FROM ${table} WHERE ${fits(project)}`;
  for (const [project, type, source] of grouped<[project: string, type: string, source: string]>(database, ["hex(project)", "typeof(source)", "hex(source)"], "project,source",
    `${pairs("knowledge_import_batches", target)} UNION ${pairs("knowledge_import_sources", "project_id")}`)) {
    const named = ids.ofBytes(unhex(project));
    if (named?.side !== side) continue;
    // The upgrade records the old project ID for each of these sources; one it cannot store would stop it after the repair.
    if (storedId(type, unhex(source)) === null) refuse("import_source_unreadable", null, named.at);
    count(sources, named.at);
  }
  return { batches, sources, unresolved };
}

interface Measured { readonly projects: StoredProjects; readonly tallies: ReadonlyMap<ProjectIdPosition, Tally>; readonly imports: Imports }
function measure(database: Database.Database, schema: number, ids: MappedIds, side: Side): Measured {
  const projects = storedProjects(database, ids);
  const tallies = new Map(projectIdPositions(schema).map(position => {
    switch (position.disposition) {
      case "history": return [position, tallyHistory(database, ids, position)] as const;
      case "refused_json": case "live_json": case "counted": return [position, tallyJson(database, ids, position)] as const;
      default: return [position, tallyColumn(database, ids, position)] as const;
    }
  }));
  return { projects, tallies, imports: storedImports(database, ids, side) };
}
const rewritten = ({ disposition }: ProjectIdPosition) => disposition === "project" || disposition === "history";
const firstOf = (counts: ReadonlyMap<number, number>): number | undefined => counts.keys().next().value;

function inspect(database: Database.Database, schema: number, input: readonly ProjectIdMapping[]): { ids: MappedIds; before: Measured; report: ProjectIdLinkReport } {
  const ids = checkedMapping(input);
  assertSupported(database, schema);
  const before = measure(database, schema, ids, "from"), { projects, tallies, imports } = before;
  for (const at of projects.to.keys()) refuse("target_in_use", null, at);
  ids.mappings.forEach((_mapping, at) => { if (!projects.from.has(at)) refuse("mapping_unknown", null, at); });
  for (const [position, tally] of tallies) {
    const taken = firstOf(tally.to), found = firstOf(tally.from);
    if (taken !== undefined) refuse("target_in_use", position, taken);
    if (found !== undefined && ["refused", "refused_json", "live_json"].includes(position.disposition)) refuse("reference_refused", position, found);
  }
  const rowsOf = (at: number, include: (position: ProjectIdPosition) => boolean) =>
    Object.fromEntries([...tallies].flatMap(([position, { from }]) => include(position) && from.has(at) ? [[positionName(position), from.get(at)!] as const] : []));
  const batches = (at: number, status: string) => imports.batches.get(batchKey(at, status)) ?? 0;
  return { ids, before, report: {
    schema,
    mappings: ids.mappings.map(({ from, to }, at) => ({
      from, to, status: projects.from.get(at)!, rows: rowsOf(at, rewritten),
      importBatches: { staging: batches(at, "staging"), published: batches(at, "published"), failed: batches(at, "failed") },
      importSources: imports.sources.get(at) ?? 0, retained: rowsOf(at, position => position.disposition === "counted"),
    })),
    unresolvedImportBatches: imports.unresolved,
  } };
}

/**
 * Checks a mapping against a database of schema `schema` and reports what the
 * repair would rewrite. Read-only; it works on a read-only connection.
 *
 * `mappings` covers every stored ID outside the grammar and nothing else, in
 * ascending byte order of `from`. Any problem is a {@link ProjectIdLinkError}.
 */
export function inspectProjectIdLinks(database: Database.Database, schema: number, mappings: readonly ProjectIdMapping[]): ProjectIdLinkReport {
  return inspect(database, schema, mappings).report;
}

const equalCounts = <Key>(left: ReadonlyMap<Key, number>, right: ReadonlyMap<Key, number>) => left.size === right.size && [...left].every(([key, value]) => right.get(key) === value);

/**
 * Rewrites every reference and then the projects themselves, inside the
 * caller's transaction with foreign keys off, as the schema acts run. It makes
 * the whole inspection again first and verifies the result afterwards; a throw
 * leaves the caller to roll everything back.
 *
 * Returns the report of the state it changed. The caller compares it with the
 * one its plan carries, before it commits.
 */
export function rewriteProjectIdLinks(database: Database.Database, schema: number, mappings: readonly ProjectIdMapping[]): ProjectIdLinkReport {
  if (!database.inTransaction || database.pragma("foreign_keys", { simple: true })) refuse("transaction_required");
  const { ids, before, report } = inspect(database, schema, mappings);

  for (const [position, { from }] of before.tallies) {
    const { table, column, where, disposition } = position;
    if (disposition === "history") {
      const update = database.prepare(`UPDATE ${table} SET ${column}=? WHERE rowid=?`);
      tallyHistory(database, ids, position, (row, text) => { if (update.run(text, row).changes !== 1) refuse("verification_failed", position); });
    } else if (disposition === "project") {
      const update = database.prepare(`UPDATE ${table} SET ${column}=? WHERE ${column}=?${where ? ` AND ${where}` : ""}`);
      for (const [at, rows] of from) if (update.run(ids.mappings[at]!.to, ids.mappings[at]!.from).changes !== rows) refuse("verification_failed", position, at);
    }
  }
  // The only statement of the product that changes a project's ID. It never reaches an ID inside the grammar, which is every ID a
  // current installation admits, and never sets one that any project, registration, remote identity or reference holds.
  const rename = database.prepare("UPDATE knowledge_projects SET id=? WHERE id=?");
  ids.mappings.forEach(({ from, to }, at) => { if (rename.run(to, from).changes !== 1) refuse("verification_failed", null, at); });

  const after = measure(database, schema, ids, "to");
  if (after.projects.total !== before.projects.total || after.projects.from.size > 0
    || ids.mappings.some((_mapping, at) => after.projects.to.get(at) !== before.projects.from.get(at))) refuse("verification_failed");
  for (const [position, was] of before.tallies) {
    const now = after.tallies.get(position)!;
    // As many rows and distinct values as before: nothing was lost and no two projects became one.
    const same = now.rows === was.rows && now.values === was.values
      && (rewritten(position) ? now.from.size === 0 && equalCounts(now.to, was.from) : equalCounts(now.from, was.from) && now.to.size === 0);
    if (!same) refuse("verification_failed", position);
  }
  if (!equalCounts(after.imports.batches, before.imports.batches) || !equalCounts(after.imports.sources, before.imports.sources)
    || after.imports.unresolved !== before.imports.unresolved || database.prepare("PRAGMA foreign_key_check").get()) refuse("verification_failed");
  return report;
}
