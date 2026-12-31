import type Database from "better-sqlite3";
import { PROJECT_IDS_NEXT_STEP, UpgradeError } from "./upgrade-contract";

/**
 * The Knowledge project IDs outside the authorization contract's grammar
 * (`ID_PATTERN` in `src/shared/contracts/operations.ts`), which the breaking
 * release needs every ID to match. Released versions accepted any trimmed ID
 * of up to 160 characters, so an installation may hold others. The explicit
 * upgrade refuses while one remains, and `project-ids inspect` lists them all,
 * page by page. Everything here only reads: no ID is changed and no
 * replacement is proposed.
 */

/**
 * The contract's grammar. It is declared here, not imported, as the other
 * store code does for the unmounted operations contract (see
 * `project-directory-queries.ts`: `unmounted.test.ts` refuses every import of
 * that contract outside the approved composition). `upgrade-project-ids.test.ts`
 * keeps this equal to the contract's pattern by reading the contract's source.
 */
export const PROJECT_ID_GRAMMAR = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** The most IDs one report (a page) lists and the most code points of one ID shown; the count is always complete. */
export const PROJECT_ID_REPORT_LIMITS = { entries: 100, idCodePoints: 200 } as const;

export interface NonConformingProjectId {
  /**
   * The stored ID, exact (U+0000 included) unless `idCut` is present. Null when
   * the stored value is not text or its bytes are not valid UTF-8; nothing is
   * decoded with replacement characters, which could name another project.
   * It is safe to copy as the project's ID only when it is not null, `idCut`
   * is absent, and it is taken as the parsed JSON string: the raw output
   * escapes characters, and a terminal or an editor may alter them.
   */
  id: string | null;
  /** The project's status; null when the stored value is neither `active` nor `archived`. */
  status: "active" | "archived" | null;
  /**
   * Present when the ID is longer than the limit. `id` is then only its first
   * {@link PROJECT_ID_REPORT_LIMITS} code points, never usable as the ID:
   * several projects may share it, and the bytes after it were not checked.
   */
  idCut?: true;
}
export interface ProjectIdReport {
  /** The grammar's source text, for the operator. */
  grammar: string;
  /** Every Knowledge project (active and archived) whose ID is outside the grammar. */
  count: number;
  /** The most entries `projects` lists. */
  limit: number;
  /** Whether `projects` lists fewer than `count`; on a page after the first, always. */
  truncated: boolean;
  /** At most `limit` of them, in ascending byte order of the stored ID, then rowid (values that are not text: NULL first, BLOB last). */
  projects: NonConformingProjectId[];
  /** The operator's line; present only when `count` is above zero. Fixed text and the count: no ID is interpolated. */
  notice?: string;
}

/** The one operator line; it names no ID, so no stored text reaches it. */
export const projectIdNotice = (count: number): string =>
  `${count} Knowledge project ID(s) do not match the contract grammar (listed in projectIds, active and archived alike): the upgrade refuses while any remains, and these projects are not reachable through the new authorization. List them all with project-ids inspect, then repair them with project-ids inspect --mapping and project-ids apply.`;

interface Row { text: 0 | 1; bytes: number | null; head: Buffer | null; status: "active" | "archived" | null }
interface StoredId { bytes: number; head: Buffer }

/** The most bytes read of one ID: enough for the shown code points plus one, at four bytes each. */
const HEAD_BYTES = (PROJECT_ID_REPORT_LIMITS.idCodePoints + 1) * 4;

/** The grammar is ASCII, so a conforming ID has as many bytes as characters, at most 160 (all of them in `head`), and one character per byte decodes it exactly. */
const conforms = (id: StoredId | null): boolean => id !== null && id.bytes <= 160 && PROJECT_ID_GRAMMAR.test(id.head.toString("latin1"));

/** The entry of one ID outside the grammar (see {@link NonConformingProjectId}). */
function entry(id: StoredId | null, status: NonConformingProjectId["status"]): NonConformingProjectId {
  if (id === null) return { id: null, status };
  const whole = id.head.length === id.bytes;
  let text: string;
  // `ignoreBOM` keeps a leading U+FEFF, which is part of the ID. `stream` leaves out a character the byte cut split; in a whole ID that is an error.
  try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(id.head, { stream: !whole }); } catch { return { id: null, status }; }
  const points = [...text];
  if (whole && points.length <= PROJECT_ID_REPORT_LIMITS.idCodePoints) return { id: text, status };
  return { id: points.slice(0, PROJECT_ID_REPORT_LIMITS.idCodePoints).join(""), status, idCut: true };
}

/**
 * Reads `knowledge_projects` in one statement, so in one snapshot (read-only,
 * any schema from 49 on): the number of all projects, and the report of the IDs
 * outside the grammar whose list starts after the first `offset` of them.
 *
 * Bounded: one row at a time, the first {@link HEAD_BYTES} bytes of an ID, a
 * status only when it is one of the two known values, and one page of entries.
 * SQLite itself still loads the text of the row it is on.
 *
 * The ID is read as bytes, never through SQLite's text functions: `substr()`
 * and `length()` on text stop at the first U+0000, so `valid\0suffix` would
 * look like the conforming `valid`.
 */
export function scanProjectIds(database: Database.Database, offset = 0): { totalProjects: number; projectIds: ProjectIdReport } {
  const rows = database.prepare(`SELECT typeof(id)='text' AS text, octet_length(id) AS bytes,
      CASE WHEN typeof(id)='text' THEN substr(CAST(id AS BLOB),1,${HEAD_BYTES}) END AS head,
      CASE WHEN status IN ('active','archived') THEN status END AS status FROM knowledge_projects ORDER BY id, rowid`).iterate() as IterableIterator<Row>;
  const projects: NonConformingProjectId[] = [];
  let totalProjects = 0, count = 0;
  for (const row of rows) {
    totalProjects++;
    // SQLite hands back the empty prefix of an empty text as NULL, so the prefix alone cannot tell it from a value that is not text.
    const id = row.text ? { bytes: row.bytes ?? 0, head: row.head ?? Buffer.alloc(0) } : null;
    if (conforms(id)) continue;
    count++;
    if (count > offset && projects.length < PROJECT_ID_REPORT_LIMITS.entries) projects.push(entry(id, row.status));
  }
  return { totalProjects, projectIds: {
    grammar: PROJECT_ID_GRAMMAR.source, count, limit: PROJECT_ID_REPORT_LIMITS.entries, truncated: count > projects.length, projects,
    ...(count > 0 ? { notice: projectIdNotice(count) } : {}),
  } };
}
/** The report of {@link scanProjectIds} from the first ID outside the grammar. */
export function inspectProjectIds(database: Database.Database): ProjectIdReport {
  return scanProjectIds(database).projectIds;
}

/**
 * Refuses an upgrade while any project ID is outside the grammar, as
 * `upgrade_project_ids_invalid`. `upgrade apply` calls it before it reads the
 * plan, and its schema transaction before the first act and before the marker:
 * a link to such a project would enter the append-only mapping journal, which
 * no later command can correct.
 */
export function refuseNonConformingProjectIds(database: Database.Database): void {
  if (inspectProjectIds(database).count > 0) throw new UpgradeError("upgrade_project_ids_invalid", PROJECT_IDS_NEXT_STEP, false, "upgrade_needed");
}
