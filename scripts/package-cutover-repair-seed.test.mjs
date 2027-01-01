import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { readBundle, RECORDS } from "./package-archive-compare.mjs";
import { checkReturnedSchedules, seedRepair, writeEditedDonor } from "./package-cutover-repair-seed.mjs";

const NOW = "2026-01-02T03:04:05.000Z", VALID = "0b7c6a52-6a86-4f0e-9d3c-0a4f0c1c2d3e", GENERATION = "a".repeat(32);
const digest = data => createHash("sha256").update(data).digest("hex");
const refusal = message => error => {
  assert.equal(error.message, `archive: ${message}`);
  assert.equal(safeFailure(error), error.message);
  return true;
};

async function privateRoot(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-repair-seed-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
const emptyProject = (id, name) => ({ project: { id, name, status: "active", revision: 1, created_at: NOW, updated_at: NOW },
  ...Object.fromEntries([...RECORDS, "history", "requiredPrincipals"].map(key => [key, []])) });

/** A bundle as 0.2.0 lays it out. */
async function writeBundle(directory, snapshot, objects = new Map()) {
  await mkdir(directory, { mode: 0o700 });
  const data = Buffer.from(JSON.stringify(snapshot)), attachments = [];
  for (const [sha256, bytes] of objects) {
    const file = join(sha256.slice(0, 2), sha256);
    await mkdir(join(directory, "attachments", sha256.slice(0, 2)), { recursive: true });
    await writeFile(join(directory, "attachments", file), bytes);
    attachments.push({ file, size: bytes.length, sha256 });
  }
  const manifest = { formatVersion: 1, applicationVersion: "0.2.0", schemaVersion: 49, createdAt: NOW, projectId: snapshot.project.id,
    data: { file: "project.json", size: data.length, sha256: digest(data) }, attachments,
    counts: Object.fromEntries([...RECORDS, "history"].map(key => [key, snapshot[key].length])) };
  await writeFile(join(directory, "project.json"), data);
  await writeFile(join(directory, "manifest.json"), JSON.stringify(manifest));
  return manifest;
}

/**
 * Just enough of the released CLI and its schedule API for the seed. `faults` changes one answer: `overview` the
 * overview, `ledger` the payload of the stopped installation, `command` a finite command's result, `ran` its target.
 */
async function fakeRelease(t, faults = {}) {
  const root = await privateRoot(t), source = Object.freeze({ home: join(root, "home") });
  await mkdir(source.home, { mode: 0o700 });
  const projects = new Map(), objects = new Map(), schedules = [], calls = [], policies = [], requests = [];
  const option = (args, name) => args[args.indexOf(name) + 1];

  const identity = { "bootstrap-owner": () => ({ principalId: "owner", token: "owner-secret" }), "create-agent": () => ({ principal: { id: "agent" } }),
    "issue-agent-token": () => ({ token: "agent-secret" }),
    "create-knowledge-project": args => { projects.set(VALID, emptyProject(VALID, option(args, "--name"))); return { project: { id: VALID } }; },
    "grant-knowledge": args => { assert.ok(projects.has(option(args, "--project-id"))); return { grant: {} }; } };
  const record = ({ projectId, ...input }, operation) => {
    const project = projects.get(projectId), row = { id: randomUUID(), project_id: projectId };
    if (operation === "create_thread") project.threads.push(row);
    else if (operation === "task_from_thread") { project.tasks.push({ ...row, current_state_json: null }); project.relations.push({ id: randomUUID(), project_id: projectId }); }
    else {
      const bytes = Buffer.from(input.dataBase64, "base64");
      assert.equal(digest(bytes), input.sha256);
      objects.set(input.sha256, bytes);
      project.attachments.push({ ...row, sha256: input.sha256, size: bytes.length });
    }
    return { value: operation === "task_from_thread" ? { task: { id: row.id }, relation: {} } : { id: row.id }, replayed: false };
  };
  const answer = async args => {
    const [command, action, first, second] = args;
    if (command === "identity") return identity[action](args);
    if (command === "auth") return { token: "installation-secret" };
    if (command === "knowledge") return record(JSON.parse(args[3]), action);
    if (action === "export-project") return writeBundle(second, projects.get(first), projects.get(first).attachments.length ? objects : new Map());
    assert.equal(action, "import-project");
    const { snapshot, manifest } = await readBundle(first);
    projects.set(manifest.projectId, structuredClone(snapshot));
    return manifest;
  };
  const overview = () => {
    const value = { mutationGeneration: GENERATION, schedules, artifacts: [], maintenance: false };
    return faults.overview && schedules.length === 2 ? faults.overview(structuredClone(value)) : value;
  };
  const save = ({ action, id, version, idempotencyKey, configuration }) => {
    assert.equal(action, "save");
    assert.match(idempotencyKey, new RegExp(`^usm1:${GENERATION}:${id}:0:[0-9a-f]{32}$`));
    schedules.push({ ...configuration, id, ownerId: "owner", version: version + 1, reason: configuration.enabled ? null : "disabled", lastResult: null, retention: "idle",
      nextAt: configuration.enabled ? new Date(Date.now() + configuration.intervalSeconds * 1000).toISOString() : null });
    return schedules.at(-1);
  };
  const ctx = Object.freeze({ root,
    async run(pkg, instance, args, env = {}) {
      assert.deepEqual([pkg, instance], ["0.2.0", source]);
      calls.push([args.slice(0, 2).join(" "), env]);
      const fault = faults.command?.(args);
      return fault ?? { status: 0, stdout: JSON.stringify(await answer(args)), stderr: "" };
    },
    async serve(pkg, instance, extra, action) {
      assert.deepEqual([pkg, instance], ["0.2.0", source]);
      policies.push(extra);
      const server = createServer((request, response) => {
        let body = "";
        request.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          requests.push([request.method, request.url, request.headers.authorization]);
          response.end(JSON.stringify(request.method === "POST" ? save(JSON.parse(body)) : overview()));
        });
      });
      await new Promise(accept => server.listen(0, "127.0.0.1", accept));
      try { return await action({ url: `http://127.0.0.1:${server.address().port}` }); }
      finally {
        await new Promise(accept => { server.close(accept); server.closeAllConnections(); });
        if (faults.ran) await writeFile(join(source.home, "exports", "user-export.json"), "{}");
      }
    },
    async readLedger(instance, name) {
      assert.deepEqual([instance, name], [source, "user-schedules.json"]);
      const payload = { format: 2, schedules, mutations: schedules.map(response => ({ response })), executions: [], mutationGeneration: GENERATION };
      const value = faults.ledger ? faults.ledger(payload) : payload;
      return value === null ? null : Buffer.from(JSON.stringify({ payload: value, sha256: "" }));
    } });
  return { ctx, source, calls, policies, requests };
}

test("the seed imports the refused ID through the release and records two schedules that never ran", async t => {
  const { ctx, source, calls, policies, requests } = await fakeRelease(t);
  const { oldId, validId, bundle, overview } = await seedRepair(ctx, source);
  // Inside the schedule policy of 0.2.0, outside the grammar of the candidate, and no option.
  assert.match(oldId, /^[a-zA-Z0-9_-]{1,120}$/);
  assert.doesNotMatch(oldId, /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/);
  assert.match(oldId, /^_/);
  assert.equal(validId, VALID);
  assert.deepEqual([bundle.manifest.projectId, bundle.snapshot.project.id, bundle.objects.size], [oldId, oldId, 2]);
  assert.deepEqual(overview.schedules.map(({ projectId, enabled, nextAt, reason }) => [projectId, enabled, nextAt === null, reason]), [[oldId, true, false, null], [validId, false, true, "disabled"]]);

  const target = join(source.home, "exports");
  assert.deepEqual(policies, [["--user-backup-enabled", "--user-backup-scopes", "knowledge-discussions", "--user-backup-projects", `${oldId},${validId}`, "--user-backup-target", `synthetic=${target}`]]);
  assert.deepEqual(await readdir(target), []);
  assert.deepEqual(requests, ["GET", "POST", "POST", "GET"].map(method => [method, "/api/user-backups", "Bearer owner-secret"]));
  assert.deepEqual(calls.filter(([name]) => name.startsWith("backup ")).map(([name]) => name), ["backup export-project", "backup import-project", "backup export-project"]);
  for (const [name, env] of calls) {
    if (name.startsWith("knowledge ")) assert.deepEqual(env, { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: "agent-secret" });
    else if (name.startsWith("backup ")) assert.deepEqual(env, { WORKTREE_CONTROL_OWNER_TOKEN: "owner-secret" });
  }
});

test("a seed that ran, saved or stored anything else fails with fixed text", async t => {
  const cases = [
    [{ overview: value => { value.schedules[0].nextAt = new Date(Date.now() + 60_000).toISOString(); return value; } }, "repair seed schedule could run during the case"],
    [{ overview: value => { value.schedules[0].reason = "policy"; return value; } }, "repair seed schedules differ from the saved ones"],
    [{ overview: value => { value.schedules.pop(); return value; } }, "repair seed schedules differ from the saved ones"],
    [{ overview: value => { value.artifacts.push({}); return value; } }, "repair seed has an export run"],
    [{ ledger: () => null }, "repair seed left no schedule ledger"],
    [{ ledger: value => ({ ...value, executions: [{}] }) }, "repair seed schedule ledger holds other records"],
    [{ ledger: value => ({ ...value, mutations: value.mutations.slice(1) }) }, "repair seed schedule ledger holds other records"],
    [{ ledger: value => ({ ...value, format: 3 }) }, "repair seed schedule ledger holds other records"],
    [{ ran: true }, "repair seed exported to its target"],
    [{ command: args => args[1] === "import-project" ? { status: 1, stdout: "", stderr: "secret" } : null }, "repair seed project import failed"],
    [{ command: args => args[1] === "create-agent" ? { status: 0, stdout: "secret", stderr: "" } : null }, "repair seed agent creation returned no JSON"],
    [{ command: args => args[1] === "create_thread" ? { status: 0, stdout: "{\"value\":{\"id\":\"x\"},\"replayed\":true}", stderr: "" } : null }, "repair seed thread was not stored"],
  ];
  for (const [faults, message] of cases) {
    const { ctx, source } = await fakeRelease(t, faults);
    await assert.rejects(seedRepair(ctx, source), refusal(message));
  }
});

test("an edited donor changes the ID and the name only, and its manifest matches the new bytes", async t => {
  const root = await privateRoot(t), directory = join(root, "edited");
  await writeBundle(join(root, "donor"), emptyProject(VALID, "Donor"));
  const donor = await readBundle(join(root, "donor"));
  await writeEditedDonor(donor, directory, { id: "_old", name: "Old" });
  const edited = await readBundle(directory);
  assert.deepEqual(edited.snapshot, { ...donor.snapshot, project: { ...donor.snapshot.project, id: "_old", name: "Old" } });
  assert.deepEqual({ ...edited.manifest, projectId: VALID, data: null }, { ...donor.manifest, data: null });
  assert.notEqual(edited.manifest.data.sha256, donor.manifest.data.sha256);
  // An existing directory is never written over.
  await assert.rejects(writeEditedDonor(donor, directory, { id: "_old", name: "Old" }), refusal("repair seed donor could not be written"));
});

test("only an empty active donor of the released format is edited", async t => {
  const root = await privateRoot(t);
  await writeBundle(join(root, "donor"), emptyProject(VALID, "Donor"));
  const donor = await readBundle(join(root, "donor")), write = changed => writeEditedDonor({ ...donor, ...changed }, join(root, "edited"), { id: "_old", name: "Old" });
  const snapshot = changed => ({ snapshot: { ...donor.snapshot, ...changed } });
  for (const key of [...RECORDS, "history", "requiredPrincipals"]) await assert.rejects(write(snapshot({ [key]: [{}] })), refusal("repair seed donor is not empty"));
  await assert.rejects(write({ objects: new Map([["x", Buffer.from("x")]]) }), refusal("repair seed donor is not empty"));
  const other = refusal("repair seed donor has another format or state");
  await assert.rejects(write(snapshot({ project: { ...donor.snapshot.project, status: "archived" } })), other);
  await assert.rejects(write({ manifest: { ...donor.manifest, formatVersion: 2 } }), other);
  await assert.rejects(write({ manifest: { ...donor.manifest, schemaVersion: 64 } }), other);
  assert.deepEqual(await readdir(root), ["donor"]);
});

const seeded = () => ({ mutationGeneration: GENERATION, artifacts: [], schedules: [
  { id: "a", ownerId: "owner", version: 1, projectId: "_old", scope: "knowledge-discussions", targetId: "synthetic", enabled: true, intervalSeconds: 2_592_000, retainCount: 3, retainDays: 14,
    nextAt: "2026-02-01T00:00:00.000Z", reason: null, lastResult: null, retention: "idle" },
  { id: "b", ownerId: "owner", version: 1, projectId: VALID, scope: "knowledge-discussions", targetId: "synthetic", enabled: false, intervalSeconds: 1_296_000, retainCount: 5, retainDays: 21,
    nextAt: null, reason: "disabled", lastResult: null, retention: "idle" },
] });
/** The overview a restored 0.2.0 gives, changed by `change`. */
const returned = (change = () => {}) => {
  const value = { ...seeded(), policy: { enabled: false } };
  for (const each of value.schedules) each.reason = "forbidden";
  change(value);
  return value;
};

test("returned schedules keep every setting and are both forbidden", () => {
  const expected = seeded();
  assert.equal(checkReturnedSchedules(returned(), expected), undefined);
  assert.deepEqual(expected, seeded());
  const refused = (change, message) => assert.throws(() => checkReturnedSchedules(returned(change), expected), refusal(message));
  for (const [key, value] of Object.entries({ id: "c", ownerId: "other", version: 2, projectId: "new", targetId: "other", enabled: false, intervalSeconds: 3600, retainCount: 4, retainDays: 15, nextAt: null, retention: "failed" })) {
    refused(({ schedules }) => { schedules[0][key] = value; }, "returned schedules differ from the seeded ones");
  }
  refused(({ schedules }) => { schedules.reverse(); }, "returned schedules differ from the seeded ones");
  refused(({ schedules }) => { schedules.pop(); }, "returned schedules differ from the seeded ones");
  for (const index of [0, 1]) for (const reason of [null, "disabled", "policy"]) refused(({ schedules }) => { schedules[index].reason = reason; }, "returned schedule is not refused as forbidden");
  refused(value => { value.mutationGeneration = "b".repeat(32); }, "returned schedules have another mutation generation");
  refused(value => { value.artifacts.push({}); }, "returned installation has an export run");
  refused(({ schedules }) => { schedules[1].lastResult = {}; }, "returned installation has an export run");
});

test("an installation returned without a ledger has no schedule", () => {
  const empty = value => { value.schedules = []; };
  assert.equal(checkReturnedSchedules(returned(empty), null), undefined);
  assert.throws(() => checkReturnedSchedules(returned(), null), refusal("returned installation has a schedule"));
  assert.throws(() => checkReturnedSchedules(returned(value => { empty(value); value.artifacts.push({}); }), null), refusal("returned installation has an export run"));
  // A missing seed overview is no request for an empty installation, and an unreadable answer is no empty one.
  for (const missing of [undefined, {}, { schedules: [] }]) assert.throws(() => checkReturnedSchedules(returned(empty), missing), refusal("seeded schedule overview is unreadable"));
  for (const unreadable of [null, undefined, {}, { ...returned(empty), mutationGeneration: "x" }, { ...returned(empty), schedules: null }]) {
    assert.throws(() => checkReturnedSchedules(unreadable, null), refusal("returned schedule overview is unreadable"));
  }
});
