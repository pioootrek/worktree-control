import { test } from "node:test";
import assert from "node:assert/strict";
import { safeFailure } from "./package-archive-baselines.mjs";
import { checkHop, checkMapping, checkSeed, checkSummaries, mappingOf, reportedComparison } from "./package-cutover-hop.mjs";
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

const projects = { rich: "id-rich", gone: "id-gone", empty: "id-empty" }, CREATED = "20000000-0000-4000-8000-000000000000", PLAN = text("a".repeat(64));
const knowledge = ids => table("knowledge_projects", ids.map(id => ({ id: text(id) })));
const mappingSeed = { tables: [knowledge(Object.values(projects))] };
/** The mapping tables after the decided upgrade. `change` may alter their rows before they are stored. */
function mapped(change = () => {}) {
  const rows = {
    registrations: [["alpha", projects.rich], ["beta", CREATED]].map(([name, parent], index) => ({ id: text(registrations[name]), parent_project_id: text(parent), incarnation: integer(index + 1) })),
    journal: [["alpha", projects.rich, "accepted_link"], ["beta", CREATED, "created_project"]].map(([name, project, basis], index) => ({
      sequence: integer(index + 1), subject_kind: "text:registration", subject_id: text(registrations[name]), subject_incarnation: integer(index + 1), project_id: text(project), basis: text(basis), plan_hash: PLAN,
    })),
    projects: [...Object.values(projects), CREATED], identities: [],
  };
  change(rows);
  return { tables: [table("projects", rows.registrations), table("project_mapping_journal", rows.journal), knowledge(rows.projects),
    { name: "remote_project_identities", columns: [{ name: "id", key: 1 }], rows: rows.identities.map(id => [text(id)]) }, table("upgrade_marker", [{ singleton: "integer:1", plan_hash: PLAN }])] };
}

test("the decision accepts the link of alpha and leaves beta to a new project", () => {
  assert.deepEqual(mappingOf({ projects, registrations, runs }), { accept: { registrationId: "id-alpha", projectId: "id-rich" }, create: "id-beta" });
});

test("the stored parents and the journal must be exactly the decided ones", () => {
  const stored = (change, created = CREATED) => () => checkMapping(mapped(change), mappingSeed, { projects, registrations }, created);
  stored()();
  // The order of rows is not part of the decision.
  stored(({ registrations: rows, journal }) => { rows.reverse(); journal.reverse(); })();
  const parents = "registrations have other parents than decided", journaled = "mapping journal records another decision", left = "upgrade left other projects than decided", run = "mapping journal records another run";
  const other = "10000000-0000-4000-8000-000000000000";
  for (const [change, message] of [
    // The ignored decision: alpha in a second new project.
    [rows => { rows.registrations[0].parent_project_id = text(other); rows.journal[0].project_id = text(other); rows.journal[0].basis = "text:created_project"; rows.projects.push(other); }, parents],
    [rows => { rows.registrations[0].parent_project_id = "null"; }, parents],
    [rows => { rows.registrations[0].parent_project_id = text(projects.gone); }, parents],
    [rows => { rows.registrations[1].parent_project_id = text(projects.rich); }, parents],
    [rows => { rows.registrations.push({ ...rows.registrations[1], id: "text:id-other" }); }, parents],
    [rows => { rows.identities.push("id-remote"); }, "upgrade mapped a remote identity"],
    [rows => { rows.projects.push(other); }, left],
    [rows => { rows.projects.shift(); }, left],
    [rows => { rows.journal[0].basis = "text:created_project"; }, journaled],
    [rows => { rows.journal[0].project_id = text(projects.gone); }, journaled],
    [rows => { rows.journal[1].subject_kind = "text:remote_identity"; }, journaled],
    [rows => { rows.journal.pop(); }, journaled],
    [rows => { rows.journal.push({ ...rows.journal[1], sequence: "integer:3" }); }, journaled],
    [rows => { rows.journal[0].plan_hash = text("b".repeat(64)); }, run],
    [rows => { rows.journal[0].subject_incarnation = "integer:2"; }, run],
    [rows => { rows.registrations[0].incarnation = rows.journal[0].subject_incarnation = "integer:0"; }, run],
  ]) refused(stored(change), message);
  // The plan named another new project than the database holds, or none.
  refused(stored(undefined, other), parents);
  refused(stored(undefined, null), "upgrade named no created project");
  refused(stored(rows => { rows.registrations[1].parent_project_id = text(projects.gone); }, projects.gone), left);
});

test("the report counts the allowances instead of naming them", () => {
  const projected = reportedComparison({ created: 1, allowances: { "first.column": 2, "second.column": 3 } });
  assert.deepEqual(projected, { created: 1, allowanceColumns: 2, allowanceCells: 5 });
});

test("only a 0.1 release starts the case", async () => {
  // Refused before the runtime is touched: this context has nothing to call.
  for (const baseline of ["0.2.0", "candidate", undefined]) await assert.rejects(checkHop({}, baseline), { message: "archive: hop case needs a 0.1 baseline" });
});
