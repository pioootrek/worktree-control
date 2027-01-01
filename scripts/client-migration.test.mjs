/**
 * The three client migration pages must name every retired client name of release 0.2.0 and say what replaces it.
 *
 * The inventories are literals read from the sources of tag v0.2.0, never derived from current code, so a page cannot
 * lose a name because the code did. A name counts as covered when it is an inline code span in the first column of any
 * table. The second column holds the replacement or the word None. Order, prose and other columns are free.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";

const words = text => text.trim().split(/\s+/);

const MCP_TOOLS = words(`
  get_identity list_projects list_worktrees get_project_status get_project_status_compact wait_for_status_change
  claim_project renew_project_claim release_project_claim start_project restart_project stop_project
  list_test_presets run_test cancel_test_run get_test_run get_test_run_status get_test_run_summary get_test_run_logs
  list_test_runs get_test_metrics compare_test_runs get_test_queue
  get_project_configuration set_project_environment list_environment_profiles save_environment_profile
  select_environment_profile delete_environment_profile list_test_environment_profiles save_test_environment_profile
  delete_test_environment_profile set_test_preset_timeout assign_test_preset_profile
  get_runtime_logs get_project_storage get_server_capacity
  configure_godot_web get_web_export_status rebuild_web_export dev_vault
  submit_remote_verification get_remote_verification get_remote_verification_logs cancel_remote_verification`);
/** MCP served each as `knowledge_<name>`, HTTP as the `operation` of `/api/knowledge`. */
const KNOWLEDGE = words(`
  project projects archive_project restore_project link_runtime
  threads thread replies reply create_thread create_reply
  tasks task create_task task_from_thread update_task task_state update_task_state relations history search
  memories memory create_memory update_memory approve_memory archive_memory restore_memory supersede_memory
  task_context export_context check_context_export
  attachments attachment attachment_policy check_attachment_batch create_attachment`);
/** The `operation` of the MCP tool `dev_vault` and of `/api/dev-vault`. */
const DEV_VAULT = words("import update list read request requests inspect-request approve reject revoke write use audit");
const IDENTITY = words(`
  bootstrap-owner recover-owner renew-owner create-agent list-agents revoke-agent
  issue-agent-token list-agent-tokens revoke-token create-knowledge-project
  grant-knowledge list-knowledge-grants revoke-knowledge-grant
  set-knowledge-role list-knowledge-roles revoke-knowledge-role
  set-runtime-delegation revoke-runtime-delegation list-runtime-access issue-runtime-credential rotate-runtime-credential`);

/** `:id` is the first variable segment of a path. A run below a project is the second one, written `:runId`. */
const HTTP_PATHS = [
  ...words(`
    /api/identity /api/identity/bootstrap /api/identity/admin
    /api/runtime/read /api/runtime/mutate /api/runtime/tests /api/runtime/configuration
    /api/knowledge /api/dev-vault /api/user-backups /api/backups /api/mcp/diagnostics
    /api/dashboard /api/dashboard/live /api/metrics /api/directories /api/events
    /api/projects /api/projects/:id /api/settings/capacity /api/settings/test-queue
    /api/test-runs/:id /api/test-runs/:id/cancel`),
  ...words(`
    metadata/refresh operation reservation tests test-runs test-runs/:runId test-metrics test-run-comparison
    godot-web godot-web/rebuild tls environment environment-profiles environment-profile-selection
    test-environment-profiles test-preset-timeouts test-preset-profiles storage/refresh storage/cache`)
    .map(path => `/api/projects/:id/${path}`),
];
/** The `operation` or `action` values behind one path. Each has its own table under a heading with the path. */
const HTTP_ACTIONS = {
  "/api/identity/admin": IDENTITY.filter(action => action !== "bootstrap-owner" && action !== "recover-owner"),
  "/api/knowledge": KNOWLEDGE,
  "/api/dev-vault": DEV_VAULT,
  "/api/runtime/read": words("list-projects project-status list-worktrees"),
  "/api/runtime/mutate": words("claim renew release start restart stop"),
  "/api/runtime/tests": words("presets enqueue status cancel wait"),
  "/api/runtime/configuration": words("profiles select_environment_profile configuration set_test_preset_timeout"),
  "/api/user-backups": words("save status artifact"),
  "/api/backups": words("create preview restore status"),
  "/api/projects/:id/operation": words("start stop restart switch"),
  "/api/projects/:id/reservation": words("acquire release force-release"),
};

/** One route pattern of 0.2.0 served both, so a page can easily merge them: the history of a project and one run of it. */
const RUN_HISTORY = {
  "/api/projects/:id/test-runs": "test_run.history_list",
  "/api/projects/:id/test-runs/:runId": "test_run.summary",
};
/** Retired addresses outside `/api`, on the worker listener and the MCP listener, with what answers instead. */
const WORKER_PATHS = { "/remote-verification/v1/poll": "worker.poll", "/remote-verification/v1/report": "worker.report" };
const MCP_ADDRESS = { "/mcp": "/mcp/operations" };

/** Removed commands only. A command that kept its name and changed its arguments is not listed. */
const CLI_COMMANDS = [
  ...IDENTITY.map(action => `identity ${action}`),
  ...["list", "add", "remove", "godot-web", "rebuild-web"].map(action => `project ${action}`),
  ...["now", "list", "export-project", "import-project", "user-cleanup list", "user-cleanup preview", "user-cleanup cleanup"].map(action => `backup ${action}`),
  ...["project", "projects", "archive_project", "restore_project", "link_runtime"].map(action => `knowledge ${action}`),
  ...["owner create", "human create", "human list", "human disable", "enroll", "recover", "knowledge-access list", "knowledge-access set",
    "knowledge-access revoke", "runtime-access list", "runtime-access set", "runtime-access revoke"].map(action => `auth provider ${action}`),
  "remote-verification provision", "remote-verification revoke-token", "mcp diagnostics",
];

const codeSpans = text => [...text.matchAll(/`([^`]+)`/g)].map(match => match[1].trim());

/** Every table body row: the code span of the nearest heading, the first column's code spans and the cells. */
function tableRows(markdown) {
  const rows = [];
  let heading = "", fenced = false, body = false;
  for (const line of markdown.split(/\r?\n/)) {
    if (/^\s*(```|~~~)/.test(line)) fenced = !fenced;
    if (fenced || !/^\s*\|/.test(line)) {
      body = false;
      if (!fenced && /^#{1,6}\s/.test(line)) heading = codeSpans(line)[0] ?? "";
      continue;
    }
    if (/^[\s|:-]+$/.test(line)) { body = true; continue; }
    if (!body) continue;
    const cells = line.trim().replace(/^\|/, "").replace(/(?<!\\)\|$/, "").split(/(?<!\\)\|/).map(cell => cell.trim().replaceAll("\\|", "|"));
    rows.push({ heading, keys: codeSpans(cells[0]), cells, replacement: cells[1] ?? "" });
  }
  return rows;
}

const readDoc = name => readFileSync(new URL(`../docs/${name}`, import.meta.url), "utf8");
const saysNone = text => /\bNone\b/.test(text);

/** One line for each name without a row, and for each of its rows that `problem` objects to. */
function findings(rows, names, problem) {
  return names.flatMap(name => {
    const own = rows.filter(row => row.keys.includes(name));
    if (own.length === 0) return [`${name}: no table row`];
    return own.map(row => problem(row, name)).filter(Boolean).map(text => `${name}: ${text}`);
  });
}
/** A code span without the method, the origin and the operations prefix, so a full address equals its short form. */
const bare = span => span.replace(/^[A-Z]+ /, "").replace(/^https?:\/\/[^/]+/, "").replace(/^\/api\/operations\//, "");
/** One line for each old address that no single table row, list item or paragraph names together with its successor. */
function unpaired(markdown, addresses) {
  const prose = markdown.replace(/^[ \t]*(```|~~~)[\s\S]*?^[ \t]*\1.*$/gm, "");
  const blocks = prose.split(/\n\s*\n|\n(?=\s*(?:\||[-*] |\d+\. |#))/).map(block => codeSpans(block).map(bare));
  return Object.entries(addresses).filter(([old, current]) => !blocks.some(spans => spans.includes(old) && spans.includes(current)))
    .map(([old, current]) => `${old}: not named together with ${current}`);
}
const assertMapped = (page, found) => assert.equal(found.length, 0, `${page}\n  ${found.join("\n  ")}`);

/** The accepted target catalogue (section 3 of the dispositions page): operation ID to the surfaces that serve it. */
const catalogue = new Map(tableRows(readDoc("authorization-operation-dispositions.md").split(/^## /m).find(section => section.startsWith("3. ")) ?? "")
  .filter(row => row.cells.length === 10 && /^[a-z_]+\.[a-z_]+$/.test(row.keys[0] ?? "")).map(row => [row.keys[0], row.cells[8]]));
const servedOn = surface => [...catalogue].filter(([, surfaces]) => surface.test(surfaces)).map(([id]) => id);
const currentTools = new Set(servedOn(/^H M/).map(id => id.replace(".", "_")));
const currentHttpOperations = new Set(servedOn(/^H(?! on the worker listener)/));
const workerOperations = servedOn(/^H on the worker listener/);

function mcpProblem({ replacement }) {
  const targets = codeSpans(replacement), unknown = targets.filter(target => !currentTools.has(target));
  if (unknown.length) return `not a current MCP tool: ${unknown.join(", ")}`;
  return targets.length || saysNone(replacement) ? null : "neither a replacement nor None";
}
const operationTargets = replacement => codeSpans(replacement).map(bare).filter(target => /^[a-z_]+\.[a-z_]+$/.test(target));
function httpProblem({ replacement }) {
  const targets = operationTargets(replacement);
  const unknown = targets.filter(target => !currentHttpOperations.has(target));
  if (unknown.length) return `not a current HTTP operation: ${unknown.join(", ")}`;
  return targets.length || saysNone(replacement) ? null : "neither a replacement nor None";
}
function runHistoryProblem({ replacement }, path) {
  const expected = RUN_HISTORY[path], targets = operationTargets(replacement);
  const others = Object.values(RUN_HISTORY).filter(operation => operation !== expected);
  return !expected || targets.includes(expected) && !others.some(other => targets.includes(other)) ? null : `must map to ${expected} and not to ${others.join(", ")}`;
}
/** A name with a table of its own may say so in words, but it may not leave the cell blank or hold only a dash. */
const dispatcherProblem = ({ replacement }) => /[a-z]/i.test(replacement) ? null : "an empty replacement";
function cliProblem({ replacement }) {
  const targets = codeSpans(replacement).map(target => target.replace(/^(worktree-control|wtc) /, ""));
  const retired = targets.filter(target => [...CLI_COMMANDS, "identity", "project"].some(command => target === command || target.startsWith(`${command} `)));
  if (retired.length) return `replaced by a removed command: ${retired.join(", ")}`;
  return targets.length || saysNone(replacement) ? null : "neither a replacement nor None";
}

test("the literal inventories keep the size of the released surface", () => {
  const distinct = names => new Set(names).size;
  assert.equal(distinct([...MCP_TOOLS, ...KNOWLEDGE.map(name => `knowledge_${name}`)]), 82);
  assert.equal(distinct(HTTP_PATHS), 42);
  assert.equal(distinct(IDENTITY), 21);
  assert.equal(distinct(CLI_COMMANDS), 53);
  assert.deepEqual(Object.fromEntries(Object.entries(HTTP_ACTIONS).map(([path, actions]) => [path, distinct(actions)])), {
    "/api/identity/admin": 19, "/api/knowledge": 37, "/api/dev-vault": 13,
    "/api/runtime/read": 3, "/api/runtime/mutate": 6, "/api/runtime/tests": 5, "/api/runtime/configuration": 4,
    "/api/user-backups": 3, "/api/backups": 4, "/api/projects/:id/operation": 4, "/api/projects/:id/reservation": 3,
  });
  for (const path of [...Object.keys(HTTP_ACTIONS), ...Object.keys(RUN_HISTORY)]) assert(HTTP_PATHS.includes(path), path);
});

test("the worker operations stay outside the targets of the ordinary API", () => {
  assert.deepEqual(workerOperations.toSorted(), Object.values(WORKER_PATHS).toSorted());
  for (const operation of workerOperations) {
    assert.equal(httpProblem({ replacement: `\`${operation}\`` }), `not a current HTTP operation: ${operation}`);
  }
});

test("a missing name, an empty replacement and an unknown target are all reported", () => {
  const rows = tableRows(["### `/old`", "| `header` | New |", "| --- | --- |", "| `a`, `b` | `session_describe` |", "| `c` | |", "| `d` | `a\\|b` |",
    "| `e` | None |", "", "```", "| `f` | None |", "```"].join("\n"));
  assert.deepEqual(rows.map(row => [row.heading, ...row.keys]), [["/old", "a", "b"], ["/old", "c"], ["/old", "d"], ["/old", "e"]]);
  assert.deepEqual(findings(rows, ["a", "b", "c", "d", "e", "f", "header"], mcpProblem),
    ["c: neither a replacement nor None", "d: not a current MCP tool: a|b", "f: no table row", "header: no table row"]);
});

test("a dispatching name needs a filled replacement cell", () => {
  const rows = tableRows(["| Old | New |", "| --- | --- |", "| `a` | |", "| `b` | - |", "| `c` | See the table below |", "| `d` |"].join("\n"));
  assert.deepEqual(findings(rows, ["a", "b", "c", "d"], dispatcherProblem),
    ["a: an empty replacement", "b: an empty replacement", "d: an empty replacement"]);
});

test("the run list and the run summary cannot share or swap their replacements", () => {
  const [list, summary] = Object.keys(RUN_HISTORY);
  const check = (...lines) => findings(tableRows(["| Old | New |", "| --- | --- |", ...lines].join("\n")), [list, summary], runHistoryProblem);
  assert.deepEqual(check(`| \`${list}\` | \`test_run.history_list\` |`, `| \`${summary}\` | \`POST /api/operations/test_run.summary\` |`), []);
  assert.equal(check(`| \`${list}\` | \`test_run.summary\` |`, `| \`${summary}\` | \`test_run.history_list\` |`).length, 2);
  assert.equal(check(`| \`${list}\`, \`${summary}\` | \`test_run.history_list\`, \`test_run.summary\` |`).length, 2);
});

test("an old address counts only next to its successor", () => {
  const problem = "/mcp: not named together with /mcp/operations";
  assert.deepEqual(unpaired("Change `/mcp`\nto `/mcp/operations`.", MCP_ADDRESS), []);
  assert.deepEqual(unpaired("| `http://127.0.0.1:4010/mcp` | `http://127.0.0.1:4010/mcp/operations` |", MCP_ADDRESS), []);
  assert.deepEqual(unpaired("Use `/mcp/operations`.", MCP_ADDRESS), [problem]);
  assert.deepEqual(unpaired("The address `/mcp` is gone.\n\nUse `/mcp/operations`.", MCP_ADDRESS), [problem]);
  assert.deepEqual(unpaired("```\n`/mcp` `/mcp/operations`\n```", MCP_ADDRESS), [problem]);
  assert.deepEqual(unpaired(["| `POST /remote-verification/v1/poll` | `POST /api/operations/worker.poll` |",
    "| `/remote-verification/v1/report` | `worker.poll` |"].join("\n"), WORKER_PATHS), ["/remote-verification/v1/report: not named together with worker.report"]);
});

test("the MCP page maps every released tool to current tools or None", () => {
  const page = "authorization-mcp-migration.md", markdown = readDoc(page), rows = tableRows(markdown);
  const names = [...MCP_TOOLS, ...KNOWLEDGE.map(name => `knowledge_${name}`)];
  // `dev_vault` may point at the table of its operations, which must then answer for each of them.
  assertMapped(page, [
    ...findings(rows, names, (row, name) => (name === "dev_vault" ? dispatcherProblem : mcpProblem)(row)),
    ...findings(rows, DEV_VAULT, mcpProblem).map(text => `dev_vault ${text}`),
    ...unpaired(markdown, MCP_ADDRESS),
  ]);
});

test("the MCP page names both permissions of the attachment batch check", () => {
  const rows = tableRows(readDoc("authorization-mcp-migration.md")).filter(row => row.keys.includes("knowledge_check_attachment_batch"));
  assert.equal(rows.length, 1);
  const notes = codeSpans(rows[0].cells[2] ?? "");
  for (const permission of ["attachments:read", "attachments:write"]) assert(notes.includes(permission), permission);
});

test("the HTTP page maps every released path and every dispatched action", () => {
  const page = "authorization-http-migration.md", markdown = readDoc(page), rows = tableRows(markdown);
  // A dispatching path may point at the table of its actions.
  assertMapped(page, [
    ...findings(rows, HTTP_PATHS, (row, path) => Object.hasOwn(HTTP_ACTIONS, path) ? dispatcherProblem(row) : httpProblem(row) ?? runHistoryProblem(row, path)),
    ...Object.entries(HTTP_ACTIONS).flatMap(([path, actions]) =>
      findings(rows.filter(row => row.heading === path), actions, httpProblem).map(text => `${path} ${text}`)),
    ...unpaired(markdown, WORKER_PATHS),
  ]);
});

test("the CLI page maps every removed command to a surviving one or None", () => {
  const page = "authorization-cli-migration.md";
  assertMapped(page, findings(tableRows(readDoc(page)), CLI_COMMANDS, cliProblem));
});
