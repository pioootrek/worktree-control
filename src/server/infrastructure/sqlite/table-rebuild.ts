import type Database from "better-sqlite3";

/** One table of a rebuild: the columns it must hold before, and the statements that replace it. */
export interface TableRebuild { readonly table: string; readonly columns: readonly string[]; readonly statements: readonly string[] }

/**
 * The statements of one table's rebuild, in order. `copy` pairs each column of
 * the new table with the expression that gives its value from the old one, so
 * a renamed or added column is explicit; include `rowid` for a table whose
 * rowid is implicit. `where` may leave rows out; only a synthetic rewind uses it.
 */
export function rebuildStatements(table: string, suffix: string, definition: string, copy: ReadonlyArray<readonly [column: string, source: string]>, where = ""): string[] {
  const replacement = `${table}${suffix}`;
  return [
    `CREATE TABLE ${replacement} ${definition}`,
    `INSERT INTO ${replacement}(${copy.map(([column]) => column).join(",")}) SELECT ${copy.map(([, source]) => source).join(",")} FROM ${table}${where ? ` WHERE ${where}` : ""}`,
    `DROP TABLE ${table}`,
    `ALTER TABLE ${replacement} RENAME TO ${table}`,
  ];
}

const word = (table: string) => new RegExp(`(^|[^A-Za-z0-9_$])${table}($|[^A-Za-z0-9_$])`);
type SchemaObject = { name: string; sql: string };
const byName = (a: SchemaObject, b: SchemaObject) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0;

/**
 * Rebuilds tables in the one schema transaction with foreign keys off, keeping
 * everything else: the explicit indexes, the tables' own triggers and every
 * trigger elsewhere whose text names one of them (dropped first, since it
 * survives the DROP but would make the RENAME fail), all re-created from their
 * stored text in creation order. Each table must hold exactly its `columns`
 * before it is replaced; the copy names them, so the new table has its
 * definition's order whatever order a lineage stored. `beforeTriggers` runs
 * after the copies, before any trigger on the tables exists again. Afterwards
 * the indexes and those triggers must be exactly what they were, by name and
 * text. `label` names the step in every refusal.
 */
export function rebuildTables(database: Database.Database, label: string, rebuilds: readonly TableRebuild[], beforeTriggers?: () => void): void {
  if (!database.inTransaction || database.pragma("foreign_keys", { simple: true })) throw new Error(`The ${label} rebuild requires the ordered schema transaction with FK enforcement disabled.`);
  const names = rebuilds.map(rebuild => rebuild.table), tables = new Set(names);
  const placeholders = names.map(() => "?").join(",");
  const indexes = database.prepare(`SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL AND tbl_name IN (${placeholders}) ORDER BY rowid`).all(...names) as SchemaObject[];
  const triggers = (database.prepare("SELECT name,tbl_name AS tableName,sql FROM sqlite_master WHERE type='trigger' ORDER BY rowid").all() as Array<SchemaObject & { tableName: string }>)
    .filter(trigger => tables.has(trigger.tableName) || names.some(table => word(table).test(trigger.sql)));

  for (const trigger of triggers) if (!tables.has(trigger.tableName)) database.exec(`DROP TRIGGER "${trigger.name.replaceAll('"', '""')}"`);
  for (const rebuild of rebuilds) {
    const columns = (database.prepare(`PRAGMA table_info("${rebuild.table}")`).all() as Array<{ name: string }>).map(column => column.name);
    if ([...columns].sort().join(",") !== [...rebuild.columns].sort().join(",")) throw new Error(`Unexpected ${rebuild.table} columns; refusing to rebuild it.`);
    for (const statement of rebuild.statements) database.exec(statement);
  }
  for (const index of indexes) database.exec(index.sql);
  beforeTriggers?.();
  for (const trigger of triggers) database.exec(trigger.sql);

  const restoredIndexes = database.prepare(`SELECT name,sql FROM sqlite_master WHERE type='index' AND sql IS NOT NULL AND tbl_name IN (${placeholders}) ORDER BY name`).all(...names);
  if (JSON.stringify(restoredIndexes) !== JSON.stringify([...indexes].sort(byName))) throw new Error(`The ${label} rebuild did not restore the indexes of its tables.`);
  const restored = new Map((database.prepare("SELECT name,sql FROM sqlite_master WHERE type='trigger'").all() as SchemaObject[]).map(row => [row.name, row.sql]));
  if (triggers.some(trigger => restored.get(trigger.name) !== trigger.sql)) throw new Error(`The ${label} rebuild did not restore the triggers of its tables.`);
}
