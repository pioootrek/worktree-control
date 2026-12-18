import type Database from "better-sqlite3";

/**
 * One stored value as its storage class and complete content: text and blobs
 * as the hex of every byte (`CAST(x AS BLOB)` keeps them all, NUL included,
 * where `quote()` stops text at the first NUL), integers in exact decimal (read
 * as BigInt), reals as the hex of their IEEE 754 double, NULL as `null`.
 */
export function cell(type: unknown, bytes: unknown, value: unknown): string {
  if (type === "null") return "null";
  if (type === "integer") return `integer:${String(value)}`;
  if (type === "real") { const buffer = Buffer.alloc(8); buffer.writeDoubleBE(value as number); return `real:${buffer.toString("hex")}`; }
  return `${String(type)}:${(bytes as Buffer).toString("hex")}`;
}
/** An SQL identifier, quoted with every embedded quote doubled. */
const identifier = (name: string) => `"${name.replaceAll("\"", "\"\"")}"`;
/**
 * How the rows of a table of the main schema are told apart: by rowid in a
 * rowid table (an ordinary or a virtual table), by the columns of the primary
 * key in key order in a `WITHOUT ROWID` table (`PRAGMA table_list` `wr`), which
 * has no rowid to name.
 */
export function rowIdentity(database: Database.Database, table: string): { withoutRowid: false } | { withoutRowid: true; key: string[] } {
  // The statement form: the table-valued pragma_table_list has a result column and a hidden argument both named `schema`.
  const listed = (database.prepare("PRAGMA main.table_list").all() as Array<{ schema: string; name: string; wr: number }>)
    .filter(entry => entry.schema === "main" && entry.name === table);
  if (listed.length !== 1) throw new Error(`No single table ${JSON.stringify(table)} in the main schema.`);
  if (listed[0].wr !== 1) return { withoutRowid: false };
  const key = (database.prepare("SELECT name,pk FROM pragma_table_info(?) WHERE pk>0 ORDER BY pk").all(table) as Array<{ name: string; pk: number }>).map(column => column.name);
  if (key.length === 0) throw new Error(`Table ${JSON.stringify(table)} has no rowid and no primary key.`);
  return { withoutRowid: true, key };
}
/**
 * The `ORDER BY` terms that read every row of `table` in one deterministic
 * order: `rowid` in a rowid table (unchanged from a plain `ORDER BY rowid`),
 * the primary-key columns in key order in a `WITHOUT ROWID` table, whose key
 * is unique under its own collations.
 */
export function rowOrder(database: Database.Database, table: string): string {
  const identity = rowIdentity(database, table);
  return identity.withoutRowid ? identity.key.map(identifier).join(",") : "rowid";
}
/** Every row of `table` as {@link Database.Statement.all} reads it, in {@link rowOrder}. */
export const orderedRows = (database: Database.Database, table: string): unknown[] =>
  database.prepare(`SELECT * FROM ${identifier(table)} ORDER BY ${rowOrder(database, table)}`).all();

/**
 * Every value of every row, exactly ({@link cell}), keyed by table and row: by
 * rowid in a rowid table, and in a `WITHOUT ROWID` table by the JSON array of
 * the exact cells of its primary-key columns in key order (complete bytes and
 * storage classes, so two distinct keys never share a name). Rows are read in
 * {@link rowOrder}; a repeated row name is refused rather than overwritten.
 */
export function exact(database: Database.Database): Record<string, Record<string, Record<string, string>>> {
  const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").pluck().all() as string[];
  return Object.fromEntries(tables.map(table => {
    const columns = (database.prepare(`PRAGMA table_info(${identifier(table)})`).all() as Array<{ name: string }>).map(column => column.name);
    const identity = rowIdentity(database, table);
    const values = columns.map(column => `typeof(${identifier(column)}),CAST(${identifier(column)} AS BLOB),${identifier(column)}`).join(",");
    const rows = database.prepare(`SELECT ${identity.withoutRowid ? "" : "rowid AS r,"}${values} FROM ${identifier(table)} ORDER BY ${rowOrder(database, table)}`)
      .raw().safeIntegers(true).all() as unknown[][];
    const offset = identity.withoutRowid ? 0 : 1;
    const named = rows.map(row => {
      const cells = Object.fromEntries(columns.map((column, index) => [column, cell(row[offset + index * 3], row[offset + 1 + index * 3], row[offset + 2 + index * 3])]));
      return [identity.withoutRowid ? JSON.stringify(identity.key.map(column => cells[column])) : String(row[0]), cells] as const;
    });
    const result = Object.fromEntries(named);
    if (Object.keys(result).length !== named.length) throw new Error(`Table ${JSON.stringify(table)} has two rows of one name.`);
    return [table, result];
  }));
}
/** The text or integer a {@link cell} holds (for reading values back). */
export const plain = (value: string) => value.startsWith("integer:") ? Number(value.slice(8)) : value === "null" ? null : Buffer.from(value.slice(value.indexOf(":") + 1), "hex").toString("utf8");
