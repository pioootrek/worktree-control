import { createHash } from "node:crypto";
import type Database from "better-sqlite3";
import { schemaTarget } from "./migration-registry";
import { PROJECT_ID_GRAMMAR } from "./upgrade-project-ids";

/**
 * Step 64: where the imported Knowledge records of a project whose ID was
 * repaired come from. It is provisional until the release candidate.
 *
 * One row per current project and Hub source. `derivation_project_id` is the
 * ID the project had when the source was imported; the IDs of the imported
 * records are derived from it, and they stay as they are. A row says that this
 * derivation verifies the source's stored records, and that the source takes
 * no new import into the project. A source whose import left no record has a
 * row too.
 *
 * The table is metadata, not authority: it names no account, grant or mapping,
 * an old ID in it opens nothing, and the security fence does not cover it.
 *
 * The step only creates the table. It reads and writes no import, so a
 * database that needs origins gets them from a later act, never from here.
 */
export const KNOWLEDGE_IMPORT_ORIGIN_VERSION = 64;

const table = `CREATE TABLE knowledge_import_origins (
  project_id TEXT NOT NULL REFERENCES knowledge_projects(id),
  source_id TEXT NOT NULL,
  derivation_project_id TEXT NOT NULL,
  PRIMARY KEY(project_id, source_id)
)`;

/** `sql` is the complete text the step executes, and the checksum covers it. */
export const knowledgeImportOriginMigration = {
  version: KNOWLEDGE_IMPORT_ORIGIN_VERSION, name: "knowledge-import-origins",
  sql: `${table};`,
};
export const knowledgeImportOriginChecksum = createHash("sha256")
  .update(`${KNOWLEDGE_IMPORT_ORIGIN_VERSION}\0${knowledgeImportOriginMigration.name}\0${knowledgeImportOriginMigration.sql}`).digest("hex");

/** DDL only; it writes no row but its `schema_migrations` entry, so it is safe before the fence attaches. */
export function applyKnowledgeImportOriginMigration(database: Database.Database): void {
  schemaTarget(KNOWLEDGE_IMPORT_ORIGIN_VERSION);
  if (database.prepare("SELECT 1 FROM schema_migrations WHERE version=64").get()) return;
  if (!database.inTransaction) throw new Error("Migration 64 requires the ordered schema transaction.");
  database.exec(knowledgeImportOriginMigration.sql);
  database.prepare("INSERT INTO schema_migrations(version,applied_at,name,checksum) VALUES(64,?,?,?)")
    .run(new Date().toISOString(), knowledgeImportOriginMigration.name, knowledgeImportOriginChecksum);
}

/** The most UTF-16 units of a source ID and of an old project ID, as every release that wrote them allowed. */
const ID_UNITS = 160;
/** The most UTF-8 bytes of that many units: three for each (a pair of units takes four). */
const ID_BYTES = ID_UNITS * 3;

/**
 * The stored ID, or null unless it is text of 1 to 160 UTF-16 units in valid
 * UTF-8. Nothing is trimmed: the released project transfer stored both IDs as
 * given, so whitespace, U+FEFF and U+0000 are characters like any other.
 */
function storedId(type: unknown, bytes: unknown): string | null {
  if (type !== "text" || !Buffer.isBuffer(bytes) || bytes.length > ID_BYTES) return null;
  let id: string;
  // `ignoreBOM` keeps a leading U+FEFF as part of the ID.
  try { id = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes); } catch { return null; }
  return id.length >= 1 && id.length <= ID_UNITS ? id : null;
}

/**
 * The rule the stored origins break, or null. Every source ID and old project
 * ID is one a release could have written, every old project ID is outside the
 * current grammar (only such an ID is repaired), and a project has one old ID
 * for all its sources. That the current project exists is the foreign-key
 * check's. The IDs are read as bytes: SQLite's text functions stop at U+0000.
 * At most {@link ID_BYTES} bytes and one more of an ID are read.
 */
export function knowledgeImportOriginViolation(database: Database.Database): string | null {
  const head = (column: string) => `typeof(${column}),substr(CAST(${column} AS BLOB),1,${ID_BYTES + 1})`;
  for (const [sourceType, source, derivationType, derivation] of database.prepare(`SELECT ${head("source_id")},${head("derivation_project_id")} FROM knowledge_import_origins`)
    .raw().iterate() as IterableIterator<unknown[]>) {
    const old = storedId(derivationType, derivation);
    if (storedId(sourceType, source) === null || old === null || PROJECT_ID_GRAMMAR.test(old)) return "knowledge import origin";
  }
  // The BINARY comparison covers every byte, those after a U+0000 included.
  return database.prepare("SELECT 1 FROM knowledge_import_origins GROUP BY project_id HAVING min(derivation_project_id)<>max(derivation_project_id) LIMIT 1").get()
    ? "knowledge import origin derivation" : null;
}
