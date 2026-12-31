import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkAdded, checkCreated, checkSame, contentOf, readBundle, summary } from "./package-archive-compare.mjs";

const AT = "2026-01-02T03:04:05.000Z", LATER = "2026-01-03T03:04:05.000Z";
const digest = data => createHash("sha256").update(data).digest("hex");
const row = (id, more = {}) => ({ id, project_id: "p", created_by: "agent", ...more });
const entry = (id, kind = "task") => ({ project_id: "p", record_kind: kind, record_id: id, operation: "created", previous_json: null, principal_id: "agent", authentication_method: "agent_token", revision: 1, created_at: AT });
const marker = (operation, revision, previous) => ({ project_id: "p", record_kind: "project", record_id: "p", operation, previous_json: JSON.stringify(previous), principal_id: "operator", authentication_method: "local_lock", revision, created_at: LATER });
const project = { id: "p", name: "P", status: "active", revision: 1, created_at: AT, updated_at: AT };
const data = Buffer.from([0, 255, 10]), file = row("a1", { size: data.length, sha256: digest(data) });

/** A bundle as `readBundle` returns it. */
function bundle({ history = [entry("t1")], formatVersion = 1, schemaVersion = 64, attachments = [], ...snapshot } = {}) {
  const lists = { threads: [], replies: [], tasks: [row("t1", { current_state_json: null })], memories: [], relations: [], importSources: [], ...snapshot };
  return {
    manifest: { formatVersion, schemaVersion, projectId: "p", attachments: attachments.map(({ size, sha256 }) => ({ file: join(sha256.slice(0, 2), sha256), size, sha256 })), data: { file: "project.json", size: 1, sha256: "" } },
    snapshot: { project, requiredPrincipals: ["agent"], ...lists, attachments, history: history.map((value, index) => ({ ordinal: index + 1, ...value })) },
    objects: new Map(attachments.map(({ sha256 }) => [sha256, data])),
  };
}
const refused = (action, message) => assert.throws(action, { message: `archive: ${message}` });

test("equal projects need every row, the history order and the same bytes", () => {
  const history = [entry("t1"), entry("h1", "thread")], original = bundle({ history, attachments: [file] });
  checkSame(original, bundle({ history, attachments: [file] }), "differs");
  const bytes = bundle({ history, attachments: [file] }); bytes.objects.set(file.sha256, Buffer.from([0, 255, 11]));
  for (const other of [bytes, bundle({ history: history.toReversed(), attachments: [file] }), bundle({ history: history.slice(1), attachments: [file] }), bundle({ history }),
    bundle({ history, attachments: [file], tasks: [row("t1", { current_state_json: "{}" })] }), bundle({ history, attachments: [file], requiredPrincipals: ["other"] })]) refused(() => checkSame(original, other, "differs"), "differs");
});

test("a missing task state is accepted only from a schema without it", () => {
  const old = bundle({ schemaVersion: 28, tasks: [row("t1")] });
  checkSame(old, bundle(), "differs");
  refused(() => checkSame(old, bundle({ tasks: [row("t1", { current_state_json: "{}" })] }), "differs"), "differs");
  for (const invalid of [bundle({ tasks: [row("t1")] }), bundle({ schemaVersion: 28 })]) refused(() => contentOf(invalid), "bundle task state does not fit its schema");
  const unordered = bundle(); unordered.snapshot.history[0].ordinal = 2;
  refused(() => contentOf(unordered), "bundle history is not numbered in order");
});

test("a created project is its bundle and exactly one marker, in format 2", () => {
  const original = bundle(), own = marker("created", 1, { import: { historyRows: 1 } }), requiredPrincipals = ["agent", "operator"];
  const after = change => bundle({ formatVersion: 2, requiredPrincipals, history: [entry("t1"), own], ...change });
  checkCreated(original, after());
  refused(() => checkCreated(original, after({ formatVersion: 1 })), "created project is not exported as format 2");
  for (const wrong of [{ ...own, principal_id: "agent" }, { ...own, authentication_method: "local_socket" }, { ...own, revision: 2 }, { ...own, previous_json: JSON.stringify({ import: { historyRows: 2 } }) }, entry("t1")]) {
    refused(() => checkCreated(original, after({ history: [entry("t1"), wrong] })), "import history entry differs");
  }
  for (const change of [{ history: [own] }, { history: [entry("t1"), own, own] }, { tasks: [] }, { requiredPrincipals: ["agent"] }]) refused(() => checkCreated(original, after(change)), "created project differs from its bundle");
});

test("an additive import holds the missing records with their history and one marker", () => {
  const thread = row("h1", { created_by: "other" }), stored = bundle(), incoming = bundle({ threads: [thread], history: [entry("t1"), { ...entry("h1", "thread"), principal_id: "other" }] });
  const own = marker("updated", 2, { id: "p", name: "P", status: "active", revision: 1, createdAt: AT, updatedAt: AT, import: { historyRows: 1 } });
  const history = [entry("t1"), { ...entry("h1", "thread"), principal_id: "other" }, own];
  const after = change => bundle({ formatVersion: 2, threads: [thread], history, requiredPrincipals: ["agent", "operator", "other"], project: { ...project, revision: 2, updated_at: LATER }, ...change });
  checkAdded(stored, incoming, after());
  for (const change of [{ project }, { threads: [] }, { threads: [{ ...thread, created_by: "agent" }] }, { formatVersion: 1 }, { history: [entry("t1"), own] }]) refused(() => checkAdded(stored, incoming, after(change)), "project differs from its records and the added ones");
});

test("a bundle on disk holds exactly its declared files, counts and bytes", async () => {
  const root = await mkdtemp(join(tmpdir(), "wtc-archive-compare-"));
  let number = 0;
  const written = async (change = {}) => {
    const { manifest, snapshot } = bundle({ attachments: [file] }), directory = join(root, String(++number)), text = JSON.stringify(snapshot);
    await mkdir(join(directory, "attachments", file.sha256.slice(0, 2)), { recursive: true });
    await writeFile(join(directory, "attachments", file.sha256.slice(0, 2), file.sha256), change.object ?? data);
    await writeFile(join(directory, "project.json"), change.text ?? text);
    const complete = { ...manifest, data: { file: "project.json", size: Buffer.byteLength(text), sha256: digest(text) }, counts: { ...summary({ manifest, snapshot }).counts, ...change.counts } };
    await writeFile(join(directory, "manifest.json"), JSON.stringify(complete));
    if (change.extra) await writeFile(join(directory, "extra"), "");
    return directory;
  };
  try {
    const read = await readBundle(await written());
    assert.equal(read.manifest.projectId, "p"); assert.deepEqual(read.objects.get(file.sha256), data); assert.equal(summary(read).counts.attachments, 1);
    for (const [change, message] of [[{ extra: true }, "bundle holds other files than it declares"], [{ object: Buffer.from([0, 255, 11]) }, "bundle attachment does not match its manifest"],
      [{ text: "{}" }, "bundle data does not match its manifest"], [{ text: "{" }, "bundle data is unreadable"], [{ counts: { tasks: 2 } }, "bundle counts do not match its records"]]) {
      await assert.rejects(readBundle(await written(change)), { message: `archive: ${message}` });
    }
    await assert.rejects(readBundle(join(root, "absent")), { message: "archive: bundle is unreadable" });
  } finally { await rm(root, { recursive: true, force: true }); }
});
