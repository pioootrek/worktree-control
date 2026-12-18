import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { cell, exact, orderedRows, rowIdentity, rowOrder } from "./fixtures/exact-rows";

/**
 * The shared exact-row snapshot (`fixtures/exact-rows.ts`) on rowid and
 * `WITHOUT ROWID` tables: rowid tables keep their rowid names and order, a
 * table without a rowid is named by the exact cells of its whole primary key.
 */
let database: Database.Database;
beforeEach(() => { database = new Database(":memory:"); });
afterEach(() => { database.close(); });

/** A composite key declared in another order than its columns, under names that need quoting. */
const KEYED = `CREATE TABLE "k ""w"("a""b" NOT NULL, c NOT NULL, v, PRIMARY KEY(c,"a""b")) WITHOUT ROWID`;
/** Key cells that differ only after a NUL, in a blob byte, past 2^53, by storage class, or by JSON punctuation. */
const TRICKY: Array<[string, string, string]> = [
  ["'x'||char(0)||'y'", "2", "'first'"],
  ["'x'||char(0)||'z'", "2", "'second'"],
  ["X'00ff'", "2", "X'00'"],
  ["X'00fe'", "2", "NULL"],
  ["9007199254740993", "1", "0.1"],
  ["9007199254740992", "1", "1.5"],
  ["1", "'1'", "'integer'"],
  ["'1'", "'1'", "'text'"],
  ["X'31'", "'1'", "'blob'"],
  [`'","]['`, "'\u00e9'", "'json'"],
];
const insert = (rows: typeof TRICKY) => { for (const [ab, c, v] of rows) database.exec(`INSERT INTO "k ""w"("a""b",c,v) VALUES(${ab},${c},${v})`); };

describe("the exact row snapshot", () => {
  it("keeps rowid names and rowid order in a rowid table, a quoted name included", () => {
    database.exec(`CREATE TABLE plain(x); CREATE TABLE "we""ird t"(id INTEGER PRIMARY KEY, y)`);
    database.exec("INSERT INTO plain(rowid,x) VALUES(3,'c'),(1,'a'),(2,'b')");
    database.exec(`INSERT INTO "we""ird t"(id,y) VALUES(20,X'00'),(10,NULL)`);
    expect(rowIdentity(database, "plain")).toEqual({ withoutRowid: false });
    expect(rowOrder(database, "plain")).toBe("rowid");
    expect(rowOrder(database, "we\"ird t")).toBe("rowid");
    const snapshot = exact(database);
    expect(Object.keys(snapshot.plain)).toEqual(["1", "2", "3"]);
    expect(snapshot.plain).toEqual({ 1: { x: "text:61" }, 2: { x: "text:62" }, 3: { x: "text:63" } });
    expect(snapshot["we\"ird t"]).toEqual({ 10: { id: "integer:10", y: "null" }, 20: { id: "integer:20", y: "blob:00" } });
    expect(orderedRows(database, "plain")).toEqual(database.prepare("SELECT * FROM plain ORDER BY rowid").all());
  });

  it("names each row of a WITHOUT ROWID table by the exact cells of its whole primary key, in key order", () => {
    database.exec(KEYED);
    insert(TRICKY);
    // What failed before: such a table has no rowid to order or name by.
    expect(() => database.prepare(`SELECT rowid FROM "k ""w"`).all()).toThrow(/no such column: rowid/);
    expect(rowIdentity(database, "k \"w")).toEqual({ withoutRowid: true, key: ["c", "a\"b"] });
    expect(rowOrder(database, "k \"w")).toBe(`"c","a""b"`);
    const rows = exact(database)["k \"w"];
    expect(Object.keys(rows)).toHaveLength(TRICKY.length);
    for (const [name, cells] of Object.entries(rows)) expect(name).toBe(JSON.stringify([cells.c, cells["a\"b"]]));
    expect(rows[JSON.stringify(["integer:2", "text:780079"])]).toEqual({ "a\"b": "text:780079", c: "integer:2", v: "text:6669727374" });
    expect(rows[JSON.stringify(["integer:2", "text:78007a"])].v).toBe("text:7365636f6e64");
    expect(rows[JSON.stringify(["integer:1", "integer:9007199254740993"])].v).toBe("real:3fb999999999999a");
    expect(rows[JSON.stringify(["integer:1", "integer:9007199254740992"])].v).toBe("real:3ff8000000000000");
    expect(rows[JSON.stringify(["text:31", "integer:1"])].v).toBe("text:696e7465676572");
    expect(rows[JSON.stringify(["text:31", "text:31"])].v).toBe("text:74657874");
    expect(rows[JSON.stringify(["text:31", "blob:31"])].v).toBe("text:626c6f62");
    expect(rows[JSON.stringify(["text:c3a9", "text:222c225d5b"])].v).toBe("text:6a736f6e");
    // Names follow the table's own key order, not insertion order.
    const order = database.prepare(`SELECT typeof(c),CAST(c AS BLOB),c,typeof("a""b"),CAST("a""b" AS BLOB),"a""b" FROM "k ""w" ORDER BY c,"a""b"`)
      .raw().safeIntegers(true).all() as unknown[][];
    expect(Object.keys(rows)).toEqual(order.map(row => JSON.stringify([cell(row[0], row[1], row[2]), cell(row[3], row[4], row[5])])));
    expect(Object.keys(rows)[0]).toBe(JSON.stringify(["integer:1", "integer:9007199254740992"]));
    expect(Object.keys(rows).at(-1)).toBe(JSON.stringify(["text:c3a9", "text:222c225d5b"]));
    expect(orderedRows(database, "k \"w")).toEqual(database.prepare(`SELECT * FROM "k ""w" ORDER BY c,"a""b"`).all());
  });

  it("reads the same snapshot, in the same order, whatever order the rows were written in", () => {
    database.exec(KEYED);
    insert(TRICKY);
    const forward = exact(database), forwardRows = orderedRows(database, "k \"w");
    database.exec(`DELETE FROM "k ""w"`);
    insert([...TRICKY].reverse());
    const backward = exact(database);
    expect(backward).toEqual(forward);
    expect(Object.keys(backward["k \"w"])).toEqual(Object.keys(forward["k \"w"]));
    expect(orderedRows(database, "k \"w")).toEqual(forwardRows);
  });

  it("tells apart keys and values that differ only after a NUL, in a blob byte, past 2^53 or by storage class", () => {
    database.exec(KEYED);
    const snapshot = (ab: string, v = "'same'") => { database.exec(`DELETE FROM "k ""w"`); insert([[ab, "1", v]]); return exact(database); };
    for (const [left, right] of [
      ["'x'||char(0)||'y'", "'x'||char(0)||'z'"], ["X'00ff'", "X'00fe'"], ["9007199254740993", "9007199254740992"], ["1", "'1'"], ["'1'", "X'31'"], ["1", "1.5"],
    ]) {
      expect(snapshot(left), `${left} / ${right}`).not.toEqual(snapshot(right));
      expect(snapshot(left), left).toEqual(snapshot(left));
    }
    // A changed value under an unchanged key shows under that same name.
    const before = snapshot("'k'"), after = snapshot("'k'", "'same'||char(0)||'!'");
    expect(Object.keys(after["k \"w"])).toEqual(Object.keys(before["k \"w"]));
    expect(after).not.toEqual(before);
  });

  it("snapshots rowid and WITHOUT ROWID tables of one database together", () => {
    database.exec(`${KEYED}; CREATE TABLE plain(x); INSERT INTO plain(x) VALUES('only')`);
    insert(TRICKY.slice(0, 2));
    const snapshot = exact(database);
    expect(Object.keys(snapshot)).toEqual(["k \"w", "plain"]);
    expect(snapshot.plain).toEqual({ 1: { x: "text:6f6e6c79" } });
    expect(Object.keys(snapshot["k \"w"])).toEqual([JSON.stringify(["integer:2", "text:780079"]), JSON.stringify(["integer:2", "text:78007a"])]);
  });
});
