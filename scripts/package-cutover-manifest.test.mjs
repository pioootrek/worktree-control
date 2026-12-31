import { test } from "node:test";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { CANDIDATE_SCHEMA, expectedRegistry, FENCED_SCHEMA, PRE_FENCE_SCHEMA, RECORDED_STEPS, REBUILT_TABLES, REQUIRED_INDEXES, transitionSteps } from "./package-cutover-manifest.mjs";

const source = name => readFile(new URL(`../src/server/infrastructure/sqlite/${name}`, import.meta.url), "utf8");

test("the recorded steps are the frozen manifest of the source, row by row", async () => {
  const text = await source("schema-freeze-manifest.test.ts");
  const rows = [...text.matchAll(/^ {2}\[(\d+), "([a-z0-9-]+)", "([0-9a-f]{64})"\],$/gm)].map(([, version, name, checksum]) => ({ version: Number(version), name, checksum }));
  assert.equal(rows.length, 37);
  assert.deepEqual(RECORDED_STEPS, rows);
  assert.deepEqual(RECORDED_STEPS.map(step => step.version), Array.from({ length: 37 }, (_, index) => index + 28));
});

test("a registry holds every version up to its schema, and names from step 28 on only", () => {
  for (const schema of [PRE_FENCE_SCHEMA, FENCED_SCHEMA, CANDIDATE_SCHEMA]) {
    const registry = expectedRegistry(schema);
    assert.deepEqual(registry.map(step => step.version), Array.from({ length: schema }, (_, index) => index + 1));
    assert.ok(registry.every(step => (step.name === null) === (step.version < 28) && (step.checksum === null) === (step.version < 28)));
  }
});

test("the transition has 15 steps from 49 and none after an establishment", () => {
  assert.deepEqual(transitionSteps(FENCED_SCHEMA).map(step => step.version), Array.from({ length: 15 }, (_, index) => index + 50));
  assert.deepEqual(transitionSteps(CANDIDATE_SCHEMA), []);
});

test("the index and table literals are those of the source", async () => {
  const remote = await source("remote-registration-migration.ts"), claims = await source("claim-cutover-migration.ts");
  const slots = await source("registration-claim-slot-migration.ts"), operator = await source("operator-principal-migration.ts");
  const history = /REMOTE_HISTORY_INDEXES = Object\.freeze\(\{\n([\s\S]*?)\n\}\);/.exec(remote)[1];
  const expected = [...history.matchAll(/^ {2}(\w+): "([^"]+)",$/gm)].map(([, name, columns]) => ({ name, sql: `CREATE INDEX ${name} ON ${columns}` }));
  assert.equal(expected.length, 5);
  assert.deepEqual(REQUIRED_INDEXES.slice(0, 5), expected);
  for (const { sql } of REQUIRED_INDEXES.slice(5, 8)) assert.ok([claims, slots].some(text => text.includes(`"${sql}"`)));
  const tables = (text, name) => [...new RegExp(`${name} = Object\\.freeze\\(\\[([^\\]]+)\\]`).exec(text)[1].matchAll(/"(\w+)"/g)].map(([, table]) => table);
  assert.deepEqual(REBUILT_TABLES, [...tables(operator, "OPERATOR_REBUILT_TABLES"), ...tables(remote, "REMOTE_REBUILT_TABLES")]);
});
