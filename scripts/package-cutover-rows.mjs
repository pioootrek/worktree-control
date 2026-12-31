// Every table and the whole catalogue of two databases that reached the candidate's schema on different paths, compared
// value by value. A difference is an error unless ALLOWANCES below names its column and the value is one this database
// itself proves to be the run's own. A failure is a fixed text with labels from this file. It never repeats a value, or a
// name read from a database, which can be as private as a value.
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";

/** The last step both paths inherit from the seed: its rows, times included, are the same bytes. */
const SEED_SCHEMA = 28;
const TARGET_SCHEMA = 64, CLAIM_CUTOVER = 61;
/** The bounds of one observation. The synthetic installation is far below them. */
const TABLE_ROWS = 20_000, OBJECTS = 2_000;
const MESSAGE = 120, PREFIX = "archive: ";
const INSTANT = /^text:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, HASH = /^text:[0-9a-f]{64}$/, REVISION = /^text:[0-9a-f]{32}$/;
const UUID = /^text:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;

const quoted = name => `"${name.replaceAll("\"", "\"\"")}"`;
/** One stored value with its storage class, so 1, 1.0, '1' and x'31' all differ, and so does text that is not UTF-8. */
function cell(type, value) {
  if (type === "text") {
    const text = value.toString("utf8");
    return Buffer.from(text, "utf8").equals(value) ? `text:${text}` : `bytes:${value.toString("hex")}`;
  }
  if (type === "blob") return `blob:${value.toString("hex")}`;
  if (type === "real") { const bits = Buffer.alloc(8); bits.writeDoubleBE(value); return `real:${bits.toString("hex")}`; }
  return type === "null" ? "null" : `${type}:${value}`;
}
/** The text of a cell that must hold text. */
export function textOf(value, problem) {
  check(typeof value === "string" && value.startsWith("text:"), problem);
  return value.slice("text:".length);
}

/** Runs inside `ctx.read`: every object of the catalogue, SQLite's own included, and every row of every table. */
export function observe(database) {
  const objects = database.prepare(`SELECT type,name,tbl_name AS "table",sql FROM sqlite_master ORDER BY type,name LIMIT ${OBJECTS + 1}`).all().map(row => ({ ...row }));
  check(objects.length <= OBJECTS, "database holds too many objects");
  const tables = objects.filter(({ type }) => type === "table").map(({ name }) => {
    const columns = database.prepare(`PRAGMA table_xinfo(${quoted(name)})`).all().map(column => ({ name: column.name, key: Number(column.pk) }));
    // Text is read as its bytes: the driver would end or repair some of it.
    const values = columns.map(column => `typeof(${quoted(column.name)}),CASE typeof(${quoted(column.name)}) WHEN 'text' THEN CAST(${quoted(column.name)} AS BLOB) ELSE ${quoted(column.name)} END`);
    const stored = database.prepare(`SELECT ${values.join(",")} FROM ${quoted(name)} LIMIT ${TABLE_ROWS + 1}`).raw().safeIntegers().all();
    check(stored.length <= TABLE_ROWS, "database table holds too many rows");
    return { name, columns, rows: stored.map(row => columns.map((_, index) => cell(row[2 * index], row[2 * index + 1]))) };
  });
  return { version: Number(database.pragma("user_version", { simple: true })), objects, tables };
}

/** The rows of one table of an observation, by column name. */
export function rowsOf(observed, name) {
  const table = observed.tables.find(each => each.name === name);
  check(table, "database lacks an expected table");
  return table.rows.map(row => Object.fromEntries(table.columns.map((column, index) => [column.name, row[index]])));
}

/** SQL with every run of white space outside strings, quoted names and comments as one space. */
export const normalizedSql = sql => sql === null ? null
  : sql.replace(/'(?:[^']|'')*'|"(?:[^"]|"")*"|`(?:[^`]|``)*`|\[[^\]]*\]|--[^\n]*\n?|\/\*[\s\S]*?\*\/|\s+/g, token => token.trim() === "" ? " " : token).trim();

/** What one run wrote and recorded itself. `source` is the schema at which its plan was made. */
function factsOf(observed, source, seed) {
  const [marker, ...otherMarkers] = rowsOf(observed, "upgrade_marker");
  check(marker && !otherMarkers.length && marker.state === "text:complete" && INSTANT.test(marker.changed_at) && HASH.test(marker.plan_hash), "database has no completed upgrade marker");
  const at = marker.changed_at, plan = marker.plan_hash;
  const [event, ...otherEvents] = rowsOf(observed, "controller_audit_events").filter(row => row.event_type === "text:authentication.upgrade_applied");
  check(event && !otherEvents.length && event.actor === "text:local-cli" && event.created_at === at, "database has no single upgrade event");
  const receipt = parse(textOf(event.details_json, "upgrade event is unreadable"), "upgrade event is unreadable")?.receipt;
  check(UUID.test(`text:${receipt}`), "upgrade event has no receipt");
  // The exact text, so nothing else in it can hide behind the substitution.
  check(event.details_json === `text:${JSON.stringify({ receipt, plan: plan.slice("text:".length), source, target: TARGET_SCHEMA })}`, "upgrade event records another run");
  const cutover = rowsOf(observed, "schema_migrations").find(row => row.version === `integer:${CLAIM_CUTOVER}`)?.applied_at;
  check(INSTANT.test(cutover), "database has no claim cutover step");
  const known = new Set(rowsOf(seed, "knowledge_projects").map(row => row.id)), created = new Map();
  for (const row of rowsOf(observed, "project_mapping_journal")) {
    if (row.basis !== "text:created_project") continue;
    check(UUID.test(row.project_id) && !known.has(row.project_id) && !created.has(row.project_id), "created project has no new identifier");
    created.set(row.project_id, `created for ${row.subject_id}`);
  }
  return { at, plan, receipt: `text:${receipt}`, event: event.details_json, cutover, created };
}

const same = name => (value, facts) => value === facts[name] ? name : null;
const created = (value, facts) => facts.created.get(value) ?? null;
/** Values that no run repeats. Each must be well formed here and different on the two paths. */
const random = shape => value => shape.test(value) ? "random" : null;
/**
 * The only columns that may differ, and only where the value equals the fact beside it. Everything else in them, and
 * every other column, is compared as stored.
 *
 * - `at`, `plan`, `receipt`, `event`: the apply runs once per path, at its own instant, from its own plan and with a
 *   random receipt. The plan's hash covers its source schema, its steps and the random project identifiers. Every act
 *   writes the one instant that the marker records.
 * - `created`: a registration without a Knowledge project gets a new one with a random identifier. It is replaced by the
 *   registration it was made for, which both paths share, so a project on another registration still differs.
 * - `cutover`: step 61 releases active reservations at the instant it records as its own.
 * - `step`: when a step after the seed's schema ran. Steps up to 28 come from the seed and stay literal.
 * - `random`: the fence's identity and epoch, and the revision that a trigger draws for the one administrator grant.
 */
const ALLOWANCES = [
  ["schema_migrations", "applied_at", (value, _, row) => Number(row.version.slice("integer:".length)) > SEED_SCHEMA && INSTANT.test(value) ? "step" : null],
  ["security_checkpoint", "installation", random(HASH), true],
  ["security_checkpoint", "epoch", random(HASH), true],
  ["role_revisions", "revision", random(REVISION), true],
  ["upgrade_marker", "changed_at", same("at")],
  ["upgrade_marker", "plan_hash", same("plan")],
  ["owner_continuity", "recorded_at", same("at")],
  ["owner_continuity", "plan_hash", same("plan")],
  ["project_mapping_journal", "plan_hash", same("plan")],
  ["project_mapping_journal", "run_receipt", same("receipt")],
  ["project_mapping_journal", "recorded_at", same("at")],
  ["project_mapping_journal", "project_id", created],
  ["projects", "parent_project_id", created],
  ["knowledge_projects", "id", created],
  ["knowledge_projects", "created_at", same("at")],
  ["knowledge_projects", "updated_at", same("at")],
  ["account_grants", "granted_at", same("at")],
  ["controller_audit_events", "details_json", same("event")],
  ["controller_audit_events", "created_at", same("at")],
  ["principal_credentials", "revoked_at", same("at")],
  ["knowledge_project_grants", "revoked_at", same("at")],
  ["reservations", "released_at", same("cutover")],
].map(([table, column, token, differs = false]) => ({ table, column, token, differs }));

/** The rows of one table with its proven values replaced, in the order of their keys. `used` counts each allowance. */
function substituted(table, facts, used, drawn) {
  const rules = table.columns.map(({ name }) => ALLOWANCES.find(rule => rule.table === table.name && rule.column === name));
  const keys = table.columns.map((column, index) => ({ index, key: column.key })).filter(({ key }) => key > 0).sort((a, b) => a.key - b.key);
  const rows = table.rows.map(row => {
    const named = Object.fromEntries(table.columns.map((column, index) => [column.name, row[index]]));
    const values = row.map((value, index) => {
      const rule = rules[index], token = rule?.token(value, facts, named) ?? null;
      if (token === null) return value;
      used.set(rule, (used.get(rule) ?? 0) + 1);
      if (rule.differs) drawn.push(value);
      // No stored cell starts like this.
      return `run:${token}`;
    });
    return { order: JSON.stringify([keys.map(({ index }) => values[index]), values]), values };
  });
  return rows.sort((a, b) => a.order < b.order ? -1 : a.order > b.order ? 1 : 0).map(({ values }) => values);
}

/** The labels a failure may carry, all written in this file. Whatever a database adds to them is `other`. */
const OTHER = "other", OBJECT_TYPES = ["table", "index", "trigger", "view"];
const allowanceLabel = rule => `${rule.table}.${rule.column}`;
const typeLabel = type => OBJECT_TYPES.find(each => each === type) ?? OTHER;
const tableLabel = table => ALLOWANCES.find(rule => rule.table === table)?.table ?? OTHER;
function columnLabel(table, column) {
  const rule = ALLOWANCES.find(each => each.table === table && each.column === column), known = tableLabel(table);
  if (rule) return allowanceLabel(rule);
  return known === OTHER ? OTHER : `${known}.${OTHER}`;
}

/** One failure with as many labels as the accepted length holds. Callers pass the labels above only. */
function refuseLabelled(problem, labels) {
  if (!labels.length) return;
  let message = problem;
  for (const label of [...new Set(labels)].sort()) {
    const more = ` ${label}`;
    if (PREFIX.length + message.length + more.length > MESSAGE - " more".length) { message += " more"; break; }
    message += more;
  }
  check(false, message);
}

function compareCatalogue(direct, hop) {
  check(direct.version === hop.version, "databases have another user version");
  const label = object => `${object.type}.${object.name}`, byLabel = observed => new Map(observed.objects.map(object => [label(object), object]));
  const left = byLabel(direct), right = byLabel(hop), missing = [], differing = [];
  let reformatted = 0;
  for (const name of new Set([...left.keys(), ...right.keys()])) {
    const a = left.get(name), b = right.get(name);
    if (!a || !b) missing.push(typeLabel((a ?? b).type));
    else if (a.table !== b.table || normalizedSql(a.sql) !== normalizedSql(b.sql)) differing.push(typeLabel(a.type));
    else if (a.sql !== b.sql) reformatted += 1;
  }
  refuseLabelled("one path lacks a catalogue object of type", missing);
  refuseLabelled("catalogue definition differs for type", differing);
  return { objects: left.size, reformatted };
}

/**
 * Compares the two observations at the candidate's schema; `seed` is the observation both paths started from. `source`
 * of a path is the schema its plan names: 64 when the establishment already ran the steps, 49 through 0.2.0. An
 * allowance that no row needs would hide a change of the migration, so it fails too. Returns counters only.
 */
export function compareDatabases({ seed, direct, hop }) {
  const { objects, reformatted } = compareCatalogue(direct.observed, hop.observed);
  const paths = [direct, hop].map(({ observed, source }) => ({ observed, facts: factsOf(observed, source, seed), used: new Map(), drawn: [] }));
  const [left, right] = paths, layouts = [], counts = [], values = [];
  let rows = 0, nonempty = 0;
  for (const table of left.observed.tables) {
    const other = right.observed.tables.find(each => each.name === table.name);
    if (!isDeepStrictEqual(table.columns, other.columns)) { layouts.push(tableLabel(table.name)); continue; }
    const a = substituted(table, left.facts, left.used, left.drawn), b = substituted(other, right.facts, right.used, right.drawn);
    if (a.length !== b.length) { counts.push(tableLabel(table.name)); continue; }
    rows += a.length;
    nonempty += a.length > 0 ? 1 : 0;
    for (const [index, row] of a.entries()) for (const [at, value] of row.entries()) if (value !== b[index][at]) values.push(columnLabel(table.name, table.columns[at].name));
  }
  refuseLabelled("column layout differs in", layouts);
  refuseLabelled("row count differs in", counts);
  refuseLabelled("row values differ in", values);
  for (const { used } of paths) refuseLabelled("no row needs the allowance", ALLOWANCES.filter(rule => !used.has(rule)).map(allowanceLabel));
  const drawn = [...left.drawn, ...right.drawn];
  check(new Set(drawn).size === drawn.length, "random values repeat");
  return {
    objects, reformatted, tables: left.observed.tables.length, nonempty, rows, created: left.facts.created.size,
    // The comparison above made both paths use every allowance equally often.
    allowances: Object.fromEntries(ALLOWANCES.map(rule => [allowanceLabel(rule), left.used.get(rule)])),
  };
}
