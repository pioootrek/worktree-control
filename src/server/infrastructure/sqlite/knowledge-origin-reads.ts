import { isUtf8 } from "node:buffer";
import type Database from "better-sqlite3";

/**
 * Which project ID an imported record's ID was derived from.
 *
 * The Hub importer hashes the target project's ID into every record ID it
 * writes. When a project's ID is repaired the records keep their IDs, so the
 * readers that recompute one need the ID the project had. It is in
 * `knowledge_import_origins`, one row per project and source.
 *
 * An origin is a claim, not a proof. It counts for a source row only when the
 * row's own ID is the importer's hash of that origin; any other row of such a
 * source has no derivation, and what it points to reads as unverified. A source
 * without an origin reads as it always has.
 */

/**
 * The schema step that creates `knowledge_import_origins`. A literal, so that
 * the readers import no migration.
 */
const IMPORT_ORIGIN_STEP = 64;

/**
 * Whether the database has the origins table, by its recorded steps. The table
 * itself is not probed: a database that recorded the step and lost the table
 * fails to read instead of passing for an older one.
 */
export function hasImportOrigins(database: Database.Database): boolean {
  return database.prepare("SELECT 1 FROM schema_migrations WHERE version >= ? LIMIT 1").get(IMPORT_ORIGIN_STEP) !== undefined;
}

/**
 * The SQL function `knowledge_import_utf8`: 1 when all three stored values,
 * passed as BLOBs, are valid UTF-8. The driver decodes an invalid sequence to
 * U+FFFD, so without this two different stored IDs could prove one hash.
 */
export function importUtf8(origin: unknown, sourceId: unknown, sourcePath: unknown): 0 | 1 {
  return [origin, sourceId, sourcePath].every(value => Buffer.isBuffer(value) && isUtf8(value)) ? 1 : 0;
}

/**
 * SQL for the project ID that the IDs of `source`'s record derive from, or NULL
 * when an origin exists and the row does not prove it. `source` is the alias of
 * a `knowledge_import_sources` row and `projectId` the SQL of its current
 * project's ID. Without `origins` (a database below step 64) it is `projectId`.
 *
 * IDs are compared as whole stored values, a U+0000 and what follows it
 * included. Both subqueries are lookups by the table's primary key.
 */
export function importDerivationSql(origins: boolean, source: string, projectId: string): string {
  if (!origins) return projectId;
  const origin = `FROM knowledge_import_origins origin WHERE origin.project_id=${source}.project_id AND origin.source_id=${source}.source_id`;
  return `CASE WHEN EXISTS (SELECT 1 ${origin}) THEN (SELECT origin.derivation_project_id ${origin}
      AND knowledge_import_utf8(CAST(origin.derivation_project_id AS BLOB),CAST(${source}.source_id AS BLOB),CAST(${source}.source_path AS BLOB))
      AND ${source}.id=knowledge_import_record_id(origin.derivation_project_id,${source}.source_id,${source}.source_path,'source'))
    ELSE ${projectId} END`;
}
