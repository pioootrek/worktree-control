import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { safeFailure } from "./package-archive-baselines.mjs";
import { expectedRegistry, REQUIRED_INDEXES } from "./package-cutover-manifest.mjs";
import { checkIndexes, checkMarker, checkRegistry, compareCatalogues, observe, ofTransition, STEP_27_INDEX } from "./package-cutover-schema.mjs";

/** The fixed text of the failure, or null. A text that the entry point would replace is no diagnosis. */
function failure(action) {
  try { action(); return null; } catch (error) { assert.equal(safeFailure(error), error.message); return error.message; }
}
const table = (name, sql = `CREATE TABLE ${name} (id TEXT)`) => ({ type: "table", name, tbl_name: name, sql });
const index = (name, sql) => ({ type: "index", name, tbl_name: "t", sql });
const trigger = (name, sql) => ({ type: "trigger", name, tbl_name: "t", sql });

test("catalogues must hold the same objects with the same definitions", () => {
  const catalogue = [index("sqlite_autoindex_t_1", null), table("t")];
  const refusal = actual => failure(() => compareCatalogues(actual, catalogue, "x"));
  assert.equal(refusal(structuredClone(catalogue)), null);
  assert.equal(failure(() => compareCatalogues([], [], "x")), "archive: x catalogue has other objects");
  assert.equal(refusal([...catalogue, table("u")]), "archive: x catalogue has other objects");
  assert.equal(refusal([catalogue[0]]), "archive: x catalogue has other objects");
  assert.equal(refusal([catalogue[0], table("t", "CREATE TABLE t (id INTEGER)")]), "archive: x catalogue has another definition");
  assert.equal(refusal([{ ...catalogue[0], tbl_name: "u" }, catalogue[1]]), "archive: x catalogue has another definition");
  assert.equal(refusal([{ ...catalogue[0], sql: "" }, catalogue[1]]), "archive: x catalogue has another definition");
});

test("a definition may differ in no character, inside a quoted value or outside", () => {
  const sql = "CREATE TABLE t (\n  kind TEXT NOT NULL CHECK(kind IN ('thread', 'reply'))\n)", expected = [table("t", sql)];
  assert.equal(failure(() => compareCatalogues([table("t", sql)], expected, "x")), null);
  for (const [from, to] of [
    ["'thread'", "'Thread'"], ["'thread'", "'th read'"], ["'thread'", "'thread '"],
    ["NOT NULL", "NOTNULL"], ["kind TEXT", "kindTEXT"], ["kind TEXT", "kind TE XT"],
    ["NOT NULL", "not null"], ["(\n  kind", "(kind"], ["', '", "','"],
  ]) {
    const altered = sql.replace(from, to);
    assert.notEqual(altered, sql);
    assert.equal(failure(() => compareCatalogues([table("t", altered)], expected, "x")), "archive: x catalogue has another definition");
  }
});

test("the reference of schema 28 runs step 27 in the text of the source", async () => {
  const source = await readFile(new URL("../src/server/infrastructure/sqlite/migrations.ts", import.meta.url), "utf8");
  assert.ok(source.includes(`database.exec(\`${STEP_27_INDEX}\`);`));
});

test("the transition owns new objects, rebuilt tables and every trigger", () => {
  const transition = ofTransition([table("t"), table("remote_workers"), index("i", "x"), trigger("old", "x")]);
  assert.deepEqual([table("t"), index("i", "x"), table("new"), index("new", "x"), table("remote_workers"), trigger("old", "x")].map(transition), [false, false, true, true, true, true]);
});

test("a registry must equal the literal steps of its schema", () => {
  for (const schema of [28, 49, 64]) assert.equal(failure(() => checkRegistry(expectedRegistry(schema), schema, "x")), null);
  const refused = "archive: x registry differs from the frozen steps";
  assert.equal(failure(() => checkRegistry(expectedRegistry(49), 64, "x")), refused);
  const forged = expectedRegistry(64);
  forged[49].checksum = "0".repeat(64);
  assert.equal(failure(() => checkRegistry(forged, 64, "x")), refused);
  const named = expectedRegistry(28);
  named[0].name = "early";
  assert.equal(failure(() => checkRegistry(named, 28, "x")), refused);
});

test("every required index must exist, exact or unique as stated", () => {
  const complete = REQUIRED_INDEXES.map(({ name, sql, unique }) => index(name, sql ?? `CREATE ${unique ? "UNIQUE " : ""}INDEX ${name}\n    ON t(id)`));
  assert.equal(failure(() => checkIndexes(complete, "x")), null);
  const refused = "archive: x lacks a required index";
  for (const position of complete.keys()) {
    assert.equal(failure(() => checkIndexes(complete.toSpliced(position, 1), "x")), refused);
    const altered = complete[position].sql.includes("UNIQUE ") ? complete[position].sql.replace("UNIQUE ", "") : complete[position].sql.replace("CREATE ", "CREATE UNIQUE ");
    assert.equal(failure(() => checkIndexes(complete.with(position, { ...complete[position], sql: altered }), "x")), refused);
  }
});

test("a marker is complete, with a plan only after an upgrade", () => {
  const row = (state, plan_hash) => [{ singleton: 1, state, plan_hash }], hash = "a".repeat(64);
  assert.equal(failure(() => checkMarker(row("complete", null), true, "x")), null);
  assert.equal(failure(() => checkMarker(row("complete", hash), false, "x")), null);
  for (const marker of [null, [], row("pending", null), [...row("complete", null), ...row("complete", null)]]) assert.equal(failure(() => checkMarker(marker, true, "x")), "archive: x upgrade marker is not complete");
  assert.equal(failure(() => checkMarker(row("complete", hash), true, "x")), "archive: x upgrade marker records another plan");
  assert.equal(failure(() => checkMarker(row("complete", null), false, "x")), "archive: x upgrade marker records another plan");
});

test("an observation reads the marker only where its table exists", () => {
  const database = catalogue => ({ prepare: sql => ({ all: () => {
    if (sql.includes("sqlite_master")) return catalogue;
    if (sql.includes("schema_migrations")) return [{ version: 1, name: null, checksum: null }];
    assert.ok(catalogue.some(object => object.name === "upgrade_marker"));
    return [{ singleton: 1, state: "complete", plan_hash: null }];
  } }) });
  assert.equal(observe(database([table("t")])).marker, null);
  assert.deepEqual(observe(database([table("upgrade_marker")])).marker, [{ singleton: 1, state: "complete", plan_hash: null }]);
});
