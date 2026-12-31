// Reads project bundles from disk and compares them record by record. Every failure is fixed text: a difference is never printed.
import { createHash } from "node:crypto";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

/** The record lists of a bundle that an import adds to; history is counted in the bundle alone. */
export const RECORDS = Object.freeze(["threads", "replies", "tasks", "memories", "relations", "attachments", "importSources"]);
/** The schema step that adds the task state column. An older release exports its tasks without it. */
const TASK_STATE_SCHEMA = 33;
/** The author of every import, whichever account wrote the records. */
const OPERATOR = "operator";
const digest = data => createHash("sha256").update(data).digest("hex");

/** `problem` is always a literal: ASCII letters, digits, spaces, dots, dashes and underscores. */
export function check(condition, problem) {
  if (!condition) throw new Error(`archive: ${problem}`);
}
export function parse(text, problem) {
  try { return JSON.parse(text); } catch { throw new Error(`archive: ${problem}`); }
}

/** One bundle whose files are exactly those its manifest declares, with their declared sizes and hashes. */
export async function readBundle(directory) {
  let entries, data, manifest;
  const objects = new Map();
  try {
    entries = (await readdir(directory, { recursive: true })).sort();
    data = await readFile(join(directory, "project.json"));
    manifest = JSON.parse(await readFile(join(directory, "manifest.json"), "utf8"));
    for (const { sha256 } of manifest.attachments) objects.set(sha256, await readFile(join(directory, "attachments", sha256.slice(0, 2), sha256)));
  } catch { throw new Error("archive: bundle is unreadable"); }
  const snapshot = parse(data.toString("utf8"), "bundle data is unreadable");
  const declared = new Set(["manifest.json", "project.json"]);
  for (const sha256 of objects.keys()) for (const path of ["attachments", join("attachments", sha256.slice(0, 2)), join("attachments", sha256.slice(0, 2), sha256)]) declared.add(path);
  check(isDeepStrictEqual(entries, [...declared].sort()), "bundle holds other files than it declares");
  check(manifest.data.size === data.length && manifest.data.sha256 === digest(data), "bundle data does not match its manifest");
  check(manifest.attachments.length === objects.size && manifest.attachments.every(({ file, size, sha256 }) =>
    file === join(sha256.slice(0, 2), sha256) && objects.get(sha256).length === size && digest(objects.get(sha256)) === sha256), "bundle attachment does not match its manifest");
  check([...RECORDS, "history"].every(key => Array.isArray(snapshot[key])), "bundle lacks a record list");
  check(isDeepStrictEqual(new Set(snapshot.attachments.map(row => row.sha256)), new Set(objects.keys()))
    && snapshot.attachments.every(row => objects.get(row.sha256).length === row.size), "bundle attachments do not match its records");
  const bundle = { directory, manifest, snapshot, objects };
  check(manifest.projectId === snapshot.project.id && isDeepStrictEqual(manifest.counts, summary(bundle).counts), "bundle counts do not match its records");
  return bundle;
}

/** What `transfer` answers about a bundle. */
export function summary({ manifest, snapshot }) {
  return {
    projectId: manifest.projectId, format: manifest.formatVersion,
    counts: Object.fromEntries([...RECORDS, "history"].map(key => [key, snapshot[key].length])),
    bytes: manifest.attachments.reduce((sum, { size }) => sum + size, manifest.data.size),
  };
}

/**
 * The project as every version must keep it: all rows with all their values, and the history in its order. The one
 * allowed difference is the task state column, which must be absent before its schema step and present from it on.
 */
export function contentOf({ manifest, snapshot }) {
  const tasks = snapshot.tasks.map(task => {
    check(Object.hasOwn(task, "current_state_json") === (manifest.schemaVersion >= TASK_STATE_SCHEMA), "bundle task state does not fit its schema");
    return { current_state_json: null, ...task };
  });
  const history = snapshot.history.map(({ ordinal, ...entry }, index) => {
    check(ordinal === index + 1, "bundle history is not numbered in order");
    return entry;
  });
  return { ...snapshot, tasks, history };
}

export function checkSame(expected, actual, problem) {
  check(isDeepStrictEqual(contentOf(actual), contentOf(expected)) && isDeepStrictEqual(actual.objects, expected.objects), problem);
}

/** The one entry an import writes in its own name, offline: the reserved operator author, never an author of the bundle. */
function importMarker(content, { projectId, operation, revision, previous }) {
  const marker = content.history.at(-1);
  check(marker !== undefined, "import left no history entry");
  const { previous_json, created_at, ...rest } = marker;
  check(isDeepStrictEqual(rest, { project_id: projectId, record_kind: "project", record_id: projectId, operation, principal_id: OPERATOR, authentication_method: "local_lock", revision })
    && isDeepStrictEqual(parse(previous_json, "import history entry is unreadable"), previous) && !Number.isNaN(Date.parse(created_at)), "import history entry differs");
  return marker;
}

/** `actual` is the export after `original` created its project: the original, its whole history in order, then one marker. */
export function checkCreated(original, actual) {
  const before = contentOf(original), after = contentOf(actual), { project } = before;
  const marker = importMarker(after, { projectId: project.id, operation: "created", revision: project.revision, previous: { import: { historyRows: before.history.length } } });
  check(actual.manifest.formatVersion === 2, "created project is not exported as format 2");
  check(isDeepStrictEqual(after, { ...before, history: [...before.history, marker], requiredPrincipals: principals(before.requiredPrincipals, OPERATOR) })
    && isDeepStrictEqual(actual.objects, original.objects), "created project differs from its bundle");
}

/** `actual` is the export after `incoming` was imported into `stored`: the missing records with their history, then one marker. */
export function checkAdded(stored, incoming, actual) {
  const before = contentOf(stored), offered = contentOf(incoming), after = contentOf(actual), { project } = before;
  const expected = { ...before }, added = [];
  for (const key of RECORDS) {
    const held = new Set(before[key].map(row => row.id)), missing = offered[key].filter(row => !held.has(row.id));
    added.push(...missing);
    expected[key] = [...before[key], ...missing].sort((a, b) => a.id < b.id ? -1 : 1);
  }
  const ids = new Set(added.map(row => row.id)), history = offered.history.filter(entry => ids.has(entry.record_id));
  const marker = importMarker(after, { projectId: project.id, operation: "updated", revision: project.revision + 1, previous: {
    id: project.id, name: project.name, status: project.status, revision: project.revision, createdAt: project.created_at, updatedAt: project.updated_at, import: { historyRows: history.length },
  } });
  expected.project = { ...project, revision: marker.revision, updated_at: marker.created_at };
  expected.history = [...before.history, ...history, marker];
  expected.requiredPrincipals = principals(before.requiredPrincipals, ...added.flatMap(row => row.created_by ?? []), ...history.map(entry => entry.principal_id), OPERATOR);
  check(added.length > 0 && actual.manifest.formatVersion === 2 && isDeepStrictEqual(after, expected)
    && isDeepStrictEqual(actual.objects, new Map([...stored.objects, ...incoming.objects])), "project differs from its records and the added ones");
}
const principals = (listed, ...more) => [...new Set([...listed, ...more])].sort();
