import { test } from "node:test";
import assert from "node:assert/strict";
import { inspect } from "node:util";
import { safeFailure } from "./package-archive-baselines.mjs";
import { compareDatabases, normalizedSql, observe, rowsOf, textOf } from "./package-cutover-rows.mjs";

const AT = { direct: "2026-01-02T03:04:05.678Z", hop: "2026-01-02T04:05:06.789Z" }, CUTOVER = { direct: "2026-01-02T03:00:00.000Z", hop: "2026-01-02T04:00:00.000Z" };
const SEEDED = "2026-01-01T00:00:00.000Z", OLD = "11111111-1111-4111-8111-111111111111";
const text = value => `text:${value}`, integer = value => `integer:${value}`;
const table = (name, columns, rows, keys = [columns[0]]) => ({ name, columns: columns.map(column => ({ name: column, key: keys.indexOf(column) + 1 })), rows });

/** An observation as `observe` returns it, with one row for every allowance, as each path leaves it. */
function lane(name, change = () => {}) {
  const direct = name === "direct", at = AT[name], digit = direct ? "a" : "b", plan = digit.repeat(64), receipt = `${digit.repeat(8)}-0000-4000-8000-000000000000`;
  // The random identifier sorts before the seeded project on one path and after it on the other.
  const created = direct ? "00000000-0000-4000-8000-000000000001" : "ffffffff-0000-4000-8000-000000000001", source = direct ? 64 : 49;
  const event = JSON.stringify({ receipt, plan, source, target: 64 });
  const tables = [
    table("schema_migrations", ["version", "applied_at"], [28, 29, 61].map(version => [integer(version), text(version === 28 ? SEEDED : version === 61 ? CUTOVER[name] : at)])),
    table("security_checkpoint", ["singleton", "installation", "epoch"], [[integer(1), text((direct ? "1" : "2").repeat(64)), text((direct ? "3" : "4").repeat(64))]]),
    table("role_revisions", ["scope_kind", "subject_id", "revision"], [[text("installation"), text("owner"), text(digit.repeat(32))]], ["scope_kind", "subject_id"]),
    table("upgrade_marker", ["singleton", "state", "changed_at", "plan_hash"], [[integer(1), text("complete"), text(at), text(plan)]]),
    table("owner_continuity", ["singleton", "recorded_at", "plan_hash"], [[integer(1), text(at), text(plan)]]),
    table("project_mapping_journal", ["sequence", "subject_id", "project_id", "basis", "plan_hash", "run_receipt", "recorded_at"], [
      [integer(1), text("alpha"), text(OLD), text("accepted_link"), text(plan), text(receipt), text(at)],
      [integer(2), text("beta"), text(created), text("created_project"), text(plan), text(receipt), text(at)],
    ]),
    table("projects", ["id", "parent_project_id"], [[text("alpha"), text(OLD)], [text("beta"), text(created)]]),
    table("knowledge_projects", ["id", "name", "created_at", "updated_at"], [[text(OLD), text("Old"), text(SEEDED), text(SEEDED)], [text(created), text("beta"), text(at), text(at)]]),
    table("account_grants", ["account_id", "granted_at"], [[text("owner"), text(at)]]),
    table("controller_audit_events", ["id", "event_type", "actor", "details_json", "created_at"], [
      [integer(1), text("settings"), text("local-user"), text("{}"), text(SEEDED)], [integer(2), text("authentication.upgrade_applied"), text("local-cli"), text(event), text(at)],
    ]),
    table("principal_credentials", ["id", "revoked_at"], [[text("c1"), text(at)]]),
    table("knowledge_project_grants", ["principal_id", "project_id", "revoked_at"], [[text("owner"), text(OLD), text(at)]], ["principal_id", "project_id"]),
    table("reservations", ["id", "released_at", "released_by"], [[text("r1"), text(SEEDED), text("local-user")], [text("r2"), text(CUTOVER[name]), text("system:claim-cutover")]]),
    table("notes", ["body"], [[text("same")]], []),
  ];
  const observed = { version: 0, objects: tables.map(each => ({ type: "table", name: each.name, table: each.name, sql: `CREATE TABLE ${each.name} (x)` })), tables };
  const place = (tableName, row, column) => { const found = tables.find(each => each.name === tableName); return [found.rows[row], found.columns.findIndex(each => each.name === column)]; };
  change({
    observed,
    get: (...cell) => { const [row, index] = place(...cell); return row[index]; },
    set: (tableName, rowIndex, column, value) => { const [row, index] = place(tableName, rowIndex, column); row[index] = value; },
  });
  return { observed, source };
}
const seed = { tables: [table("knowledge_projects", ["id"], [[text(OLD)]])] };
const compare = (changeHop, changeDirect) => compareDatabases({ seed, direct: lane("direct", changeDirect), hop: lane("hop", changeHop) });
/** A well-formed identifier that a database could hold and no failure may repeat. */
const PRIVATE = "acme_private_ledger";
function refused(message, changeHop, changeDirect) {
  assert.throws(() => compare(changeHop, changeDirect), error => {
    assert.equal(error.message, `archive: ${message}`);
    assert.equal(safeFailure(error), error.message);
    assert.ok(!inspect(error).includes(PRIVATE));
    return true;
  });
}

test("two paths that differ only in their own run's values are equal", () => {
  const result = compare();
  assert.deepEqual({ ...result, allowances: undefined }, { objects: 14, reformatted: 0, tables: 14, nonempty: 14, rows: 21, created: 1, allowances: undefined });
  assert.equal(Object.keys(result.allowances).length, 22);
  assert.equal(result.allowances["schema_migrations.applied_at"], 2);
  assert.ok(Object.values(result.allowances).every(count => count > 0));
});

test("an allowed column still refuses every value that the run does not prove", () => {
  const other = text("2026-01-02T04:05:06.790Z");
  refused("row values differ in schema_migrations.applied_at", ({ set }) => set("schema_migrations", 0, "applied_at", other));
  refused("row values differ in schema_migrations.applied_at", ({ set }) => set("schema_migrations", 1, "applied_at", text("yesterday")));
  refused("row values differ in owner_continuity.plan_hash", ({ set }) => set("owner_continuity", 0, "plan_hash", text("c".repeat(64))));
  refused("row values differ in account_grants.granted_at", ({ set }) => set("account_grants", 0, "granted_at", other));
  refused("row values differ in knowledge_projects.created_at", ({ set }) => set("knowledge_projects", 0, "created_at", other));
  refused("row values differ in knowledge_projects.updated_at", ({ set }) => set("knowledge_projects", 1, "updated_at", other));
  refused("row values differ in principal_credentials.revoked_at", ({ set }) => set("principal_credentials", 0, "revoked_at", "null"));
  refused("row values differ in reservations.released_at", ({ set }) => set("reservations", 1, "released_at", other));
  refused("row values differ in reservations.other", ({ set }) => set("reservations", 1, "released_by", text("local-user")));
  refused("row values differ in security_checkpoint.epoch", ({ set }) => set("security_checkpoint", 0, "epoch", text("short")));
  refused("row values differ in role_revisions.revision", ({ set }) => set("role_revisions", 0, "revision", text("B".repeat(32))));
  // A project attached to the other registration is another project, although its identifier is as random as before.
  refused("row values differ in projects.parent_project_id", ({ get, set }) => { set("projects", 0, "parent_project_id", get("projects", 1, "parent_project_id")); set("projects", 1, "parent_project_id", text(OLD)); });
});

test("every other column, row, column list and object is compared as stored", () => {
  refused("row values differ in other", ({ set }) => set("notes", 0, "body", "blob:73616d65"));
  refused("row count differs in other", ({ observed }) => observed.tables.at(-1).rows.push([text("more")]));
  refused("column layout differs in other", ({ observed }) => { observed.tables.at(-1).columns[0].name = "text"; });
  refused("row values differ in knowledge_projects.other other", ({ set }) => { set("notes", 0, "body", text("x")); set("knowledge_projects", 1, "name", text("x")); });
  refused("databases have another user version", ({ observed }) => { observed.version = 1; });
  refused("catalogue definition differs for type table", ({ observed }) => { observed.objects.at(-1).sql = "CREATE TABLE notes (y)"; });
  refused("one path lacks a catalogue object of type index", ({ observed }) => observed.objects.push({ type: "index", name: "extra", table: "notes", sql: null }));
  refused("one path lacks a catalogue object of type table", ({ observed }) => observed.objects.pop());
  assert.equal(compare(({ observed }) => { observed.objects.at(-1).sql = "CREATE TABLE notes\n  (x)"; }).reformatted, 1);
});

test("no name from a database reaches a failure", () => {
  // The same private table on a path, before `change`.
  const holding = (change = () => {}) => ({ observed }) => {
    observed.tables.push(table(PRIVATE, [`${PRIVATE}_key`], [[text("same")]]));
    observed.objects.push({ type: "table", name: PRIVATE, table: PRIVATE, sql: `CREATE TABLE ${PRIVATE} (${PRIVATE}_key)` });
    change(observed.tables.at(-1), observed.objects.at(-1));
  };
  assert.equal(compare(holding(), holding()).tables, 15);
  refused("one path lacks a catalogue object of type table", holding());
  refused("one path lacks a catalogue object of type other", ({ observed }) => observed.objects.push({ type: PRIVATE, name: PRIVATE, table: PRIVATE, sql: null }));
  refused("catalogue definition differs for type table", holding((_, object) => { object.sql += " STRICT"; }), holding());
  refused("column layout differs in other", holding(({ columns }) => { columns[0].name = `${PRIVATE}_id`; }), holding());
  refused("row count differs in other", holding(({ rows }) => rows.push([text(PRIVATE)])), holding());
  refused("row values differ in other", holding(({ rows }) => { rows[0][0] = text(PRIVATE); }), holding());
  // A private column of a table that this script knows.
  const widened = value => ({ observed }) => {
    const known = observed.tables.find(({ name }) => name === "account_grants");
    known.columns.push({ name: PRIVATE, key: 0 });
    known.rows[0].push(text(value));
  };
  refused("column layout differs in account_grants", widened("same"));
  refused("row values differ in account_grants.other", widened("changed"), widened("same"));
});

test("the run's own facts must hold together", () => {
  refused("database has no completed upgrade marker", ({ set }) => set("upgrade_marker", 0, "state", text("pending")));
  refused("database has no single upgrade event", ({ set }) => set("controller_audit_events", 1, "created_at", text(SEEDED)));
  refused("upgrade event records another run", ({ get, set }) => set("controller_audit_events", 1, "details_json", get("controller_audit_events", 1, "details_json").replace("49", "64")));
  refused("created project has no new identifier", ({ set }) => set("project_mapping_journal", 1, "project_id", text(OLD)));
  // An upgrade that no longer writes a value makes its allowance a gap in the comparison.
  const unlinked = ({ set }) => set("principal_credentials", 0, "revoked_at", "null");
  refused("no row needs the allowance principal_credentials.revoked_at", unlinked, unlinked);
  const epoch = ({ set }) => set("security_checkpoint", 0, "epoch", text("9".repeat(64)));
  refused("random values repeat", epoch, epoch);
});

test("a long list of differences stays within one accepted message", () => {
  const many = ({ observed }) => { for (const each of observed.tables) if (each.name !== "upgrade_marker") each.columns.push({ name: "added", key: 0 }); };
  assert.throws(() => compare(many), error => error.message.endsWith(" more") && error.message.length <= 120 && safeFailure(error) === error.message);
});

test("only white space outside strings, quoted names and comments is normalized", () => {
  assert.equal(normalizedSql("CREATE  TABLE\n\t\"a  b\" (x DEFAULT 'it''s  1')"), "CREATE TABLE \"a  b\" (x DEFAULT 'it''s  1')");
  for (const [a, b] of [["SELECT 'a  b'", "SELECT 'a b'"], ["[a  b]", "[a b]"], ["`a  b`", "`a b`"], ["x -- a\ny", "x -- a y"], ["/* a  b */", "/* a b */"], ["A", "a"]]) assert.notEqual(normalizedSql(a), normalizedSql(b));
  assert.equal(normalizedSql(null), null);
});

/** Answers the statements of `observe` as the installed driver does: raw rows, big integers and text as its bytes. */
function database(rows) {
  return {
    pragma: () => 0,
    prepare: sql => {
      if (sql.includes("sqlite_master")) return { all: () => [{ type: "table", name: "t\"x", table: "t\"x", sql: "CREATE TABLE" }] };
      if (sql.startsWith("PRAGMA")) { assert.equal(sql, "PRAGMA table_xinfo(\"t\"\"x\")"); return { all: () => [{ name: "id", pk: 1 }, { name: "v", pk: 0 }] }; }
      assert.match(sql, /FROM "t""x" LIMIT 20001$/);
      const statement = { raw: () => statement, safeIntegers: () => statement, all: () => rows };
      return statement;
    },
  };
}
test("values keep their storage class and their exact bytes", () => {
  const values = [["null", null], ["integer", 9_007_199_254_740_993n], ["real", 1], ["real", -0], ["text", Buffer.from("1\0\u017c")], ["text", Buffer.from([0xff])], ["blob", Buffer.from("1")]];
  const observed = observe(database(values.map(([type, value], index) => ["integer", BigInt(index), type, value])));
  assert.deepEqual(rowsOf(observed, "t\"x").map(row => row.v),
    ["null", "integer:9007199254740993", "real:3ff0000000000000", "real:8000000000000000", "text:1\0\u017c", "bytes:ff", "blob:31"]);
  assert.deepEqual(observed.tables[0].columns, [{ name: "id", key: 1 }, { name: "v", key: 0 }]);
  assert.throws(() => observe(database(Array(20_001).fill(["integer", 1n, "null", null]))), { message: "archive: database table holds too many rows" });
  assert.throws(() => rowsOf(observed, "absent"), { message: "archive: database lacks an expected table" });
  assert.equal(textOf("text:text:x", "unreadable"), "text:x");
  assert.throws(() => textOf("blob:31", "unreadable"), { message: "archive: unreadable" });
});
