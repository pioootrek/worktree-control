import { test } from "node:test";
import assert from "node:assert/strict";
import { safeFailure } from "./package-archive-baselines.mjs";
import { checkHop, checkSeed, checkSummaries } from "./package-cutover-hop.mjs";
import { RUNS } from "./package-cutover-seed.mjs";

const text = value => `text:${value}`, integer = value => value === null ? "null" : `integer:${value}`;
const table = (name, rows) => {
  const columns = Object.keys(rows[0]);
  return { name, columns: columns.map((column, index) => ({ name: column, key: index === 0 ? 1 : 0 })), rows: rows.map(row => columns.map(column => row[column])) };
};
const registrations = { alpha: "id-alpha", beta: "id-beta" }, runs = RUNS.map((_, index) => `run-${index}`), seeded = { registrations, runs };
const AT = "2026-01-01T00:00:00.000Z";
const runRows = () => RUNS.map((run, index) => ({
  id: text(runs[index]), project_id: text(registrations[run.repository]), preset_id: text(`node:${run.script}`), phase: text(run.phase), exit_code: integer(run.exitCode), queued_at: text(AT), finished_at: text(AT),
}));
const registry = schema => Array.from({ length: schema }, (_, index) => ({ version: integer(index + 1) }));
const seedOf = (rows = runRows(), schema = 28) => ({ tables: [table("schema_migrations", registry(schema)), table("test_runs", rows)] });

/** The summary tables a database holds after step 29. `change` may alter one summary before it is stored. */
function summarized(change = () => {}, alter = () => {}) {
  const totals = new Map(), rows = RUNS.map((run, index) => {
    const projectId = registrations[run.repository];
    const value = { runId: runs[index], projectId, presetId: `node:${run.script}`, phase: run.phase, exitCode: run.exitCode, finishedAt: AT };
    change(value, index);
    const json = JSON.stringify(value), bytes = Buffer.byteLength(json), total = totals.get(projectId) ?? { records: 0, bytes: 0 };
    totals.set(projectId, { records: total.records + 1, bytes: total.bytes + bytes });
    return { run_id: text(runs[index]), project_id: text(projectId), queued_at: text(AT), terminal: "integer:1", bytes: integer(bytes), summary_json: text(json) };
  });
  const coverage = [...totals].map(([id, total]) => ({ project_id: text(id), records: integer(total.records), bytes: integer(total.bytes), evicted: "integer:0", last_pruned_at: "null" }));
  alter({ rows, coverage });
  return { tables: [table("test_run_summaries", rows), table("test_summary_coverage", coverage)] };
}
function refused(action, message) {
  assert.throws(action, error => {
    assert.equal(error.message, `archive: ${message}`);
    assert.equal(safeFailure(error), error.message);
    return true;
  });
}

test("the seed must hold exactly its ten runs at schema 28 and no summary", () => {
  checkSeed(seedOf(), seeded);
  const changed = (index, change) => { const rows = runRows(); Object.assign(rows[index], change); return seedOf(rows); };
  // A cancelled run may end with any exit code; a finished one may not.
  checkSeed(changed(3, { exit_code: "integer:143" }), seeded);
  refused(() => checkSeed(changed(0, { exit_code: "integer:1" }), seeded), "hop seed stored another exit code");
  refused(() => checkSeed(changed(0, { phase: "text:failed" }), seeded), "hop seed stored another run");
  refused(() => checkSeed(changed(0, { project_id: "text:id-beta" }), seeded), "hop seed stored another run");
  refused(() => checkSeed(changed(4, { finished_at: "null" }), seeded), "hop seed stored another run");
  refused(() => checkSeed(seedOf(runRows().slice(1)), seeded), "hop seed holds another number of runs");
  refused(() => checkSeed(seedOf(runRows(), 29), seeded), "hop seed has another schema");
  refused(() => checkSeed({ tables: [...seedOf().tables, ...summarized().tables] }, seeded), "hop seed already holds summaries");
});

test("every run needs its own summary, and coverage is their sum", () => {
  const result = checkSummaries(summarized(), seedOf(), registrations);
  assert.equal(result.rows, 10);
  assert.equal(result.coverage, 2);
  assert.ok(result.bytes > 0);
  const summaries = (change, alter) => () => checkSummaries(summarized(change, alter), seedOf(), registrations);
  refused(summaries((value, index) => { if (index === 2) value.exitCode = 0; }), "run summary differs from its run");
  refused(summaries((value, index) => { if (index === 2) value.phase = "passed"; }), "run summary differs from its run");
  refused(summaries(undefined, ({ rows }) => { rows[0].terminal = "integer:0"; }), "run summary row differs from its run");
  refused(summaries(undefined, ({ rows }) => { rows[0].bytes = "integer:1"; }), "run summary row differs from its run");
  refused(summaries(undefined, ({ rows }) => { rows[0].summary_json = "blob:00"; }), "run summary is unreadable");
  refused(summaries(undefined, ({ rows }) => rows.pop()), "database lacks run summaries");
  refused(summaries(undefined, ({ coverage }) => coverage.pop()), "database lacks summary coverage");
  refused(summaries(undefined, ({ coverage }) => { coverage[0].records = "integer:6"; }), "summary coverage differs from its summaries");
  refused(summaries(undefined, ({ coverage }) => { coverage[1].evicted = "integer:1"; }), "summary coverage differs from its summaries");
});

test("only a 0.1 release starts the case", async () => {
  // Refused before the runtime is touched: this context has nothing to call.
  for (const baseline of ["0.2.0", "candidate", undefined]) await assert.rejects(checkHop({}, baseline), { message: "archive: hop case needs a 0.1 baseline" });
});
