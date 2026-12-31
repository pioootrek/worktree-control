import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { OPERATOR_PRINCIPAL_ID } from "@/shared/contracts/operator-provenance";
import { PROJECT_ID_REPAIR_LIMITS, type RepairMapping } from "./project-id-repair-evidence";
import { PROJECT_ID_GRAMMAR } from "./upgrade-project-ids";

/**
 * The recorded results of completed Hub imports into the projects whose ID the
 * offline repair changes, for the local operator, who is not their author and
 * so cannot replay them.
 *
 * It only reads the stored batch rows. It runs no import, acts as no author,
 * opens no repository or attachment, and an old ID in it grants nothing.
 *
 * The caller owns the database, has recognised a trusted state and compares the
 * preflight before and after the call, as `project-ids inspect` does. It passes
 * `unrepaired` only when the repair evidence is absent, and refuses evidence
 * that does not verify: such evidence is never the same as none.
 */

/** One Hub source a project had at the repair: the old ID, the current one and the source ID, each exactly as stored. */
export interface RepairedImportSource extends RepairMapping { readonly sourceId: string }
/** One batch that was published at the repair, by its `rowid` under the caller's ownership. */
export interface RepairedImportResult extends RepairMapping { readonly rowid: bigint }
/**
 * Whose imports are listed:
 *
 * - `unrepaired`: those of every stored project whose ID is outside the grammar.
 * - `repaired`: exactly `results`, the batches that verified evidence proves were
 *   published at the repair (`repairSources` and `repairResults` of
 *   `project-id-repair-evidence.ts`). `sources` come in strict byte order of
 *   `from`, then of `sourceId`; `results` in the same order of `from`, then by
 *   creation time, ID and rowid. The sources tell a recorded source's other
 *   batches, which are only counted, from those of a source imported later,
 *   which are not. A published batch of a recorded source that is not the next
 *   result, or a result that is no such batch, refuses the listing.
 */
export type ProjectIdImportSelection =
  | { readonly state: "unrepaired" }
  | { readonly state: "repaired"; readonly sources: Iterable<RepairedImportSource>; readonly results: Iterable<RepairedImportResult> };

/** The most entries of one page and its most bytes as indented JSON with every character outside printable ASCII escaped. A selection has the bounds of the evidence, {@link PROJECT_ID_REPAIR_LIMITS}. */
export const PROJECT_ID_IMPORT_LIMITS = { entries: 100, bytes: 256 * 1024, startCodePoints: 200 } as const;

/** Why a listing is refused: `selection_mismatch` when the stored batches are not the ones the evidence names. The names are fixed; no stored value is part of one. */
export type ProjectIdImportRefusal = "offset_invalid" | "offset_out_of_range" | "selection_invalid" | "selection_bounds" | "selection_mismatch";
export class ProjectIdImportError extends Error {
  constructor(readonly reason: ProjectIdImportRefusal) {
    super(`The listing of recorded imports was refused (${reason}).`);
    this.name = "ProjectIdImportError";
  }
}
function refuse(reason: ProjectIdImportRefusal): never { throw new ProjectIdImportError(reason); }

/**
 * The text fields: the column and the most UTF-16 units a release wrote there.
 * `--batch-id` had no bound, so the bound of `id` is only the most that is shown.
 */
const TEXT_FIELDS = {
  id: ["id", 1_024], planId: ["plan_id", 222], planHash: ["plan_hash", 64], sourceId: ["source_id", 160], sourceCommit: ["source_commit", 40],
  targetProjectId: ["target_project_id", 160], targetProjectName: ["target_project_name", 120], actorPrincipalId: ["actor_principal_id", 160],
  authenticationMethod: ["authentication_method", 32], createdAt: ["created_at", 24], updatedAt: ["updated_at", 24], publishedAt: ["published_at", 24],
  sourceRepository: ["source_repository", 4_096],
} as const;
type TextField = keyof typeof TEXT_FIELDS;
type ShownField = Exclude<TextField, "sourceRepository">;
const FIELDS = Object.keys(TEXT_FIELDS) as TextField[];

/** Why a stored value is null in an entry although the row holds something else, or no text at all. */
export interface ImportFieldNotShown {
  readonly field: ShownField;
  readonly reason: "not_text" | "invalid_utf8" | "too_long";
  /** The stored length; null for a stored NULL. */
  readonly bytes: number | null;
  /** With `too_long` only: the first code points, for recognition. It is never the value, and the bytes after it were not checked. */
  readonly start?: string;
}
/**
 * What a completed import's row must satisfy, as every release wrote it:
 *
 * - `stored_text`: each text is exact UTF-8 within its field's bound (`id`: any length);
 * - `plan_hash`, `source_commit`: lowercase hex of the right length;
 * - `plan_id`: made of the source ID, the commit and the plan hash;
 * - `expected_revision`: none, or a positive integer;
 * - `progress`: every item was imported;
 * - `timestamps`: the three times are in the form the releases wrote;
 * - `error`: none is stored;
 * - `authentication_method`: one that a release recorded for another author than the operator;
 * - `author`: the principal exists.
 */
export type ImportCheck = "stored_text" | "plan_hash" | "source_commit" | "plan_id" | "expected_revision" | "progress" | "timestamps" | "error" | "authentication_method" | "author";

/** The stored result of one completed import. A null text field is explained in `notShown`; a null number with a failed check is malformed. */
export interface RecordedImport extends Readonly<Record<ShownField, string | null>> {
  /** The project ID the import was made under; `targetProjectId` is the current one. The same before the repair. */
  readonly recordedTargetProjectId: string | null;
  /** Whether `id` is the one derived from the plan and the recorded project, or was given by its author; null when that cannot be told. */
  readonly idKind: "derived" | "explicit" | null;
  readonly expectedTargetRevision: number | null;
  readonly status: "published";
  readonly cursor: number | null;
  readonly totalItems: number | null;
  /** The source's path on the importing machine is stored; it is never shown. */
  readonly sourceRepositoryPresent: boolean;
  /** An error is stored, which no completed import has; its text is never shown. */
  readonly errorPresent: boolean;
  /** Every check held. The row then agrees with itself; nothing proves who wrote it. */
  readonly verified: boolean;
  readonly failedChecks: readonly ImportCheck[];
  readonly notShown: readonly ImportFieldNotShown[];
}
export interface RecordedImportPage {
  /** Every completed import of the selection; the operator's own are not among them. */
  readonly count: number;
  /** The most entries of a page. A page may end earlier at its byte bound. */
  readonly limit: number;
  readonly offset: number;
  /** The offset of the next page; null on the last one. */
  readonly nextOffset: number | null;
  readonly imports: readonly RecordedImport[];
  /** Imports of the selection that are not listed: another author's unfinished or failed ones, and the reserved operator's. */
  readonly notListed: { readonly unpublished: number; readonly operator: number };
}

const HEX40 = /^[0-9a-f]{40}$/, HEX64 = /^[0-9a-f]{64}$/;
const METHODS: ReadonlySet<string | null> = new Set(["owner_session", "agent_token", "worker_token", "installation_token", "none", "legacy_unknown"]);
const ID_UNITS = 160, ID_BYTES = ID_UNITS * 3;
const byBytes = (a: string, b: string) => Buffer.compare(Buffer.from(a, "utf8"), Buffer.from(b, "utf8"));
/** Text that UTF-8 keeps: bound to a query, a lone surrogate would name another row. */
const storableId = (value: unknown): value is string => typeof value === "string" && value.length >= 1 && value.length <= ID_UNITS && Buffer.from(value, "utf8").toString("utf8") === value;

/** Decodes stored bytes exactly, a leading U+FEFF included; null when they are not UTF-8. A character that the cut of a prefix split is left out. */
function decoded(bytes: Buffer, whole: boolean): string | null {
  try { return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes, { stream: !whole }); } catch { return null; }
}

interface RepairedProject { readonly from: string; readonly to: string; readonly sources: Set<string> }
/** The pairs by project, one project in memory at a time. */
function* repairedProjects(pairs: Iterable<RepairedImportSource>): Generator<RepairedProject> {
  const targets = new Set<string>();
  let project: RepairedProject | undefined, previous = "", total = 0;
  for (const { from, to, sourceId } of pairs) {
    if (!storableId(from) || !storableId(to) || !storableId(sourceId)) return refuse("selection_invalid");
    if (++total > PROJECT_ID_REPAIR_LIMITS.sources) return refuse("selection_bounds");
    if (project?.from === from) {
      if (project.to !== to || byBytes(previous, sourceId) >= 0) return refuse("selection_invalid");
    } else {
      if (PROJECT_ID_GRAMMAR.test(from) || !PROJECT_ID_GRAMMAR.test(to) || targets.has(to) || (project && byBytes(project.from, from) >= 0)) return refuse("selection_invalid");
      if (project) yield project;
      if (targets.add(to).size > PROJECT_ID_REPAIR_LIMITS.mappings) return refuse("selection_bounds");
      project = { from, to, sources: new Set() };
    }
    project.sources.add(sourceId);
    previous = sourceId;
  }
  if (project) yield project;
}

const iterable = (value: unknown): boolean => typeof (value as Partial<Iterable<unknown>> | null | undefined)?.[Symbol.iterator] === "function";

/** A batch of the selection. `recorded` is its old project ID; undefined when that is still its target. */
interface SelectedBatch { readonly rowid: bigint; readonly published: boolean; readonly operator: boolean; readonly recorded?: string }
// The method and the author name the operator together from step 56 on. At 49 no release wrote the method, so nobody is taken for the operator there.
const BATCH = `rowid,status='published',actor_principal_id='${OPERATOR_PRINCIPAL_ID}' AND authentication_method='local_lock'`;
const batch = ([rowid, published, operator]: unknown[], recorded?: string): SelectedBatch => ({ rowid: rowid as bigint, published: published === 1n, operator: operator === 1n, recorded });

/**
 * The batches in the listing's order: projects in byte order of the old ID, and
 * in each its imports by creation time, ID and rowid. The repair and the
 * upgrade change none of these, so the order is the same before and after.
 *
 * The recorded results have that order too. Each is compared with its batch as
 * both are read, so none is kept here, and at most one is read beyond the
 * batches it could be.
 *
 * IDs are compared as bytes, never through SQLite's text functions, which stop
 * at U+0000. A stored project is joined by rowid, because an ID that is not
 * valid UTF-8 would not name it again.
 */
function* selectedBatches(database: Database.Database, selection: ProjectIdImportSelection): Generator<SelectedBatch> {
  if (selection.state === "unrepaired") {
    const batches = database.prepare(`SELECT ${BATCH} FROM knowledge_import_batches WHERE target_project_id=(SELECT id FROM knowledge_projects WHERE rowid=?) ORDER BY created_at,id,rowid`).raw().safeIntegers(true);
    for (const [rowid, type, bytes, head] of database.prepare(`SELECT rowid,typeof(id),octet_length(id),substr(CAST(id AS BLOB),1,${ID_UNITS}) FROM knowledge_projects ORDER BY id,rowid`)
      .raw().safeIntegers(true).iterate() as IterableIterator<unknown[]>) {
      // The grammar is ASCII: a conforming ID has one byte per character, so all of it is in `head`.
      if (type === "text" && (bytes as bigint) <= ID_UNITS && Buffer.isBuffer(head) && PROJECT_ID_GRAMMAR.test(head.toString("latin1"))) continue;
      for (const row of batches.iterate(rowid) as IterableIterator<unknown[]>) yield batch(row);
    }
    return;
  }
  // Anything else than the two known states, such as a refused receipt, is not a reason to list more.
  if (selection.state !== "repaired" || !iterable(selection.sources) || !iterable(selection.results)) return refuse("selection_invalid");
  const batches = database.prepare(`SELECT ${BATCH},typeof(source_id),octet_length(source_id),substr(CAST(source_id AS BLOB),1,${ID_BYTES}) FROM knowledge_import_batches WHERE target_project_id=? ORDER BY created_at,id,rowid`)
    .raw().safeIntegers(true);
  const results = selection.results[Symbol.iterator]();
  const nextResult = (): RepairedImportResult | undefined => {
    const next = results.next();
    if (next.done) return undefined;
    return typeof next.value?.rowid === "bigint" ? next.value : refuse("selection_invalid");
  };
  try {
    let result = nextResult();
    for (const { from, to, sources } of repairedProjects(selection.sources)) {
      for (const row of batches.iterate(to) as IterableIterator<unknown[]>) {
        const [type, bytes, head] = row.slice(3);
        const sourceId = type === "text" && Buffer.isBuffer(head) && BigInt(head.length) === bytes ? decoded(head, true) : null;
        // The evidence takes no source ID that no release could write, so nobody can tell whose batch this is.
        if (!storableId(sourceId)) return refuse("selection_mismatch");
        if (!sources.has(sourceId)) continue;
        const selected = batch(row, from);
        if (selected.published) {
          if (!result || result.rowid !== selected.rowid || result.from !== from || result.to !== to) return refuse("selection_mismatch");
          result = nextResult();
        }
        yield selected;
      }
    }
    if (result) return refuse("selection_mismatch");
  } finally { results.return?.(); }
}

/** One row by rowid: each text's storage class, length and bounded bytes, then the numbers and the flags. Neither the repository's path nor an error's text leaves this module. */
const ROW = `SELECT ${FIELDS.map(field => { const [column, units] = TEXT_FIELDS[field]; return `typeof(${column}),octet_length(${column}),CASE WHEN typeof(${column})='text' THEN substr(CAST(${column} AS BLOB),1,${units * 3}) END`; }).join(",")},
  ${["expected_target_revision", "cursor", "total_items"].map(column => `CASE WHEN typeof(${column})='integer' THEN ${column} END`).join(",")},
  expected_target_revision IS NULL,error IS NOT NULL,EXISTS(SELECT 1 FROM remote_principals WHERE id=actor_principal_id)
  FROM knowledge_import_batches WHERE rowid=?`;

interface StoredText { readonly value: string | null; readonly notShown?: Omit<ImportFieldNotShown, "field"> }
function storedText(type: unknown, length: unknown, head: unknown): StoredText {
  const bytes = length as number | null;
  if (type !== "text") return { value: null, notShown: { reason: "not_text", bytes } };
  // SQLite hands back the empty prefix of an empty text as NULL.
  const stored = Buffer.isBuffer(head) ? head : Buffer.alloc(0), whole = stored.length === bytes, text = decoded(stored, whole);
  if (text === null) return { value: null, notShown: { reason: "invalid_utf8", bytes } };
  return whole ? { value: text } : { value: null, notShown: { reason: "too_long", bytes, start: [...text].slice(0, PROJECT_ID_IMPORT_LIMITS.startCodePoints).join("") } };
}
const canonicalTime = (value: string | null) => { const time = Date.parse(value ?? ""); return Number.isFinite(time) && new Date(time).toISOString() === value; };
const integer = (value: unknown): number | null => typeof value === "number" && Number.isSafeInteger(value) ? value : null;

function recordedImport(row: unknown[], recorded: string | undefined): RecordedImport {
  const texts = Object.fromEntries(FIELDS.map((field, index) => [field, storedText(row[index * 3], row[index * 3 + 1], row[index * 3 + 2])])) as Record<TextField, StoredText>;
  const { sourceRepository, ...shown } = texts;
  const value = Object.fromEntries(Object.entries(shown).map(([field, text]) => [field, text.value])) as Record<ShownField, string | null>;
  const notShown = (Object.keys(shown) as ShownField[]).flatMap(field => { const reason = shown[field].notShown; return reason ? [{ field, ...reason }] : []; });
  const [revision, cursor, totalItems] = row.slice(FIELDS.length * 3).map(integer), [noRevision, error, author] = row.slice(FIELDS.length * 3 + 3).map(flag => flag === 1);
  const recordedTargetProjectId = recorded ?? value.targetProjectId, { planId, planHash, sourceId, sourceCommit } = value;

  const withinBound = (field: TextField) => {
    const { value: text, notShown: hidden } = texts[field];
    if (field === "id") return text !== null || hidden?.reason === "too_long";
    return text !== null && text.length >= 1 && text.length <= TEXT_FIELDS[field][1];
  };
  const checks: Record<ImportCheck, boolean> = {
    stored_text: FIELDS.every(withinBound),
    plan_hash: planHash !== null && HEX64.test(planHash),
    source_commit: sourceCommit !== null && HEX40.test(sourceCommit),
    plan_id: planHash !== null && sourceId !== null && sourceCommit !== null && planId === `hub:${sourceId}:${sourceCommit}:${planHash.slice(0, 16)}`,
    expected_revision: noRevision || (revision !== null && revision > 0),
    progress: cursor !== null && cursor >= 0 && cursor === totalItems,
    timestamps: canonicalTime(value.createdAt) && canonicalTime(value.updatedAt) && canonicalTime(value.publishedAt),
    error: !error,
    authentication_method: METHODS.has(value.authenticationMethod),
    author,
  };
  const failedChecks = (Object.keys(checks) as ImportCheck[]).filter(check => !checks[check]);

  // The derived form is short ASCII, so an ID that is too long or not UTF-8 was given by the author. With a damaged plan ID a mismatch proves nothing.
  const derived = planId !== null && recordedTargetProjectId !== null
    && value.id === `hub-import:${createHash("sha256").update(`${planId}\0${recordedTargetProjectId}`).digest("hex").slice(0, 24)}`;
  const idKind = derived ? "derived" : checks.plan_id && recordedTargetProjectId !== null ? "explicit" : null;
  return {
    ...value, recordedTargetProjectId, idKind, expectedTargetRevision: revision, status: "published", cursor, totalItems,
    sourceRepositoryPresent: sourceRepository.value !== "", errorPresent: error, verified: failedChecks.length === 0, failedChecks, notShown,
  };
}

/** An upper bound of an entry's bytes in an indented document, whichever characters the terminal-safe output escapes: each escape takes six. */
const outputBytes = (entry: RecordedImport) => JSON.stringify({ imports: [entry] }, null, 2).replace(/[^\x20-\x7e\n]/g, "\\u0000").length;

/**
 * One page of the recorded results of completed imports, after the first
 * `offset` of them (see {@link ProjectIdImportSelection} for whose, and
 * {@link selectedBatches} for the order). A row that fails a check is listed
 * with it. Throws only a {@link ProjectIdImportError}, SQLite's own error, or
 * what the caller's `sources` and `results` throw; then there is no page.
 *
 * Every call reads the whole selection, so the counts are complete and all of
 * the evidence was read and compared before anything is returned: a recorded
 * result that changed after one page refuses the next, whichever page had it.
 * In memory are one page, the new project IDs and one project's source IDs,
 * next to what the evidence's own iterators hold; a text is read up to its
 * field's bound.
 */
export function listRecordedImports(database: Database.Database, selection: ProjectIdImportSelection, offset = 0): RecordedImportPage {
  if (!Number.isSafeInteger(offset) || offset < 0) refuse("offset_invalid");
  const read = database.prepare(ROW).raw(), imports: RecordedImport[] = [];
  let count = 0, unpublished = 0, operator = 0, bytes = 0, full = false;
  for (const selected of selectedBatches(database, selection)) {
    if (selected.operator) { operator++; continue; }
    if (!selected.published) { unpublished++; continue; }
    if (++count <= offset || full) continue;
    const entry = recordedImport(read.get(selected.rowid) as unknown[], selected.recorded);
    bytes += outputBytes(entry);
    // The first entry always fits: the bounds of its fields keep it far below the page's.
    if (imports.length > 0 && bytes > PROJECT_ID_IMPORT_LIMITS.bytes) { full = true; continue; }
    imports.push(entry);
    full = imports.length === PROJECT_ID_IMPORT_LIMITS.entries;
  }
  if (offset > 0 && offset >= count) refuse("offset_out_of_range");
  const end = offset + imports.length;
  return { count, limit: PROJECT_ID_IMPORT_LIMITS.entries, offset, nextOffset: end < count ? end : null, imports, notListed: { unpublished, operator } };
}
