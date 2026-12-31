import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { RECORDS, readBundle } from "./package-archive-compare.mjs";
import { checkMigratedLedger, checkRepair, checkSeededLedger, parseLedger, returnFromRepair, runCandidateTwice, startWithoutLedger } from "./package-cutover-repair.mjs";
import { databaseContents, FENCE_REFUSED } from "./package-cutover-return.mjs";

const digest = data => createHash("sha256").update(data).digest("hex");
const stored = payload => Buffer.from(JSON.stringify({ payload, sha256: digest(JSON.stringify(payload)) }));
const refused = message => ({ message: `archive: ${message}` });

const GENERATION = "a".repeat(32), CURRENT = "user-schedules.json", KEPT = "user-schedules.format-2.json";
const settings = { scope: "knowledge-discussions", targetId: "t", intervalSeconds: 2_592_000, retainCount: 3, retainDays: 14 };
const released = (projectId, enabled) => ({ ...settings, projectId, enabled, id: `id-${projectId}`, ownerId: "owner-id", version: 1, nextAt: enabled ? 9e12 : null,
  actor: { principalId: "owner-id", principalKind: "owner", credentialId: "c", authenticationMethod: "owner_session" }, restoreGeneration: "g", reason: null, retention: "idle" });
const RELEASED = { format: 2, schedules: [released("_old", true), released("valid", false)], executions: [], mutations: [{ key: "1" }, { key: "2" }], mutationGeneration: GENERATION };
const migrated = (projectId, enabled, suspended) => ({ ...settings, projectId, enabled, id: `id-${projectId}`, owner: { kind: "account", accountId: "owner-id" }, version: 1,
  restoreGeneration: "g", nextAt: null, suspended, reason: null, retention: "idle" });
const MIGRATED = { format: 3, schedules: [migrated("_old", true, "upgraded"), migrated("valid", false, null)], executions: [] };
const seeded = parseLedger(stored(RELEASED));
const listed = ({ id, projectId, enabled }, reason) => ({ ...settings, id, projectId, enabled, ownerId: "owner-id", version: 1, nextAt: enabled ? "2255-01-01T00:00:00.000Z" : null, reason, lastResult: null, retention: "idle" });
const overviewOf = (...reasons) => ({ mutationGeneration: GENERATION, schedules: RELEASED.schedules.map((each, index) => listed(each, reasons[index])), artifacts: [], maintenance: false });
const OVERVIEW = overviewOf(null, "disabled");

test("a ledger is a payload with its digest and nothing else", () => {
  assert.deepEqual(seeded.record.payload, RELEASED);
  assert.throws(() => parseLedger(null), refused("schedule ledger is missing"));
  for (const text of ["{", "null", "[]", '{"payload":{}}', '{"payload":{},"sha256":"x"}', `{"payload":null,"sha256":"${"a".repeat(64)}"}`, `{"payload":{},"sha256":"${"a".repeat(64)}","more":1}`]) {
    assert.throws(() => parseLedger(Buffer.from(text)), refused("schedule ledger is unreadable"));
  }
});

test("the seeded ledger holds one waiting and one disabled schedule and no run", () => {
  const seed = { oldId: "_old", validId: "valid", overview: OVERVIEW }, checked = change => () => checkSeededLedger(parseLedger(stored({ ...RELEASED, ...change })), seed);
  checked({})();
  assert.throws(checked({ format: 3 }), refused("seeded ledger has another format"));
  for (const change of [{ executions: [{}] }, { mutations: [] }, { schedules: [RELEASED.schedules[0]] }]) assert.throws(checked(change), refused("seeded ledger holds other records"));
  assert.throws(checked({ schedules: [released("_old", false), released("valid", false)] }), refused("seeded ledger holds other schedules"));
  assert.throws(checked({ schedules: [released("_old", true), released("valid", true)] }), refused("seeded ledger holds other schedules"));
  assert.throws(checked({ mutationGeneration: "b".repeat(32) }), refused("seeded ledger has another mutation generation"));
});

test("a migrated ledger keeps the settings, stops the enabled schedule and carries no credential", () => {
  const checked = payload => () => checkMigratedLedger(parseLedger(stored(payload)), seeded), [first, second] = MIGRATED.schedules;
  checked(MIGRATED)();
  for (const payload of [RELEASED, { ...MIGRATED, mutationGeneration: GENERATION }, { ...MIGRATED, executions: [{}] }, { ...MIGRATED, schedules: [first] },
    ...[{ suspended: null }, { projectId: "new" }, { nextAt: 1 }, { version: 2 }, { actor: {} }].map(change => ({ ...MIGRATED, schedules: [{ ...first, ...change }, second] }))]) {
    assert.throws(checked(payload), refused("candidate migrated the schedules differently"));
  }
});

const answer = (value, status = 0) => status ? { status, stdout: "", stderr: `${JSON.stringify(value)}\n` } : { status, stdout: JSON.stringify(value), stderr: "" };

/** An upgraded installation in memory. `starts` are the ledgers after each start; a missing entry leaves a file alone. */
function candidateInstallation({ ledgers = { [CURRENT]: stored(RELEASED) }, starts, read = {}, rows = 1 }) {
  const files = new Map(Object.entries(ledgers)), packages = [];
  let started = 0, thread = null;
  const ctx = {
    readLedger: async (_, name) => files.get(name) ?? null,
    files: async () => Object.fromEntries([...files.keys(), "state.sqlite3"].map(name => [`data/state.sqlite3.backup-operations/${name}`, "digest"])),
    read: async (_, query) => query({ prepare: () => ({ get: () => ({ n: rows }) }) }),
    serve: async (pkg, _, args, action) => {
      packages.push(pkg);
      for (const [name, bytes] of Object.entries(starts[started++] ?? {})) files.set(name, bytes);
      return action({ url: "" });
    },
    run: async (pkg, _, [command, operation, , input]) => {
      assert.deepEqual([pkg, command], ["candidate", "knowledge"]);
      if (operation === "create_thread") { thread = { id: "later", ...JSON.parse(input) }; return answer({ thread }); }
      assert.deepEqual(JSON.parse(input), { projectId: "new", threadId: "later" });
      return answer({ ...thread, ...read });
    },
  };
  return { ctx, packages };
}

test("two candidate starts migrate the ledger once, keep its copy and the later record", async () => {
  const reordered = Buffer.from(JSON.stringify({ sha256: seeded.record.sha256, payload: RELEASED }));
  const first = { [CURRENT]: stored(MIGRATED), [KEPT]: stored(RELEASED) };
  const run = options => { const { ctx, packages } = candidateInstallation({ starts: [first, {}], ...options }); return runCandidateTwice(ctx, {}, "new", seeded).then(value => ({ value, packages })); };
  assert.deepEqual(await run({}), { value: { threadId: "later", ledgerCopyByteIdentical: true, ledgerBytesStable: true }, packages: ["candidate", "candidate"] });
  // Another order of keys is reported, not refused.
  const { value } = await run({ starts: [{ ...first, [KEPT]: reordered }, { [CURRENT]: Buffer.from(JSON.stringify({ sha256: digest(JSON.stringify(MIGRATED)), payload: MIGRATED })) }] });
  assert.deepEqual([value.ledgerCopyByteIdentical, value.ledgerBytesStable], [false, false]);

  const other = stored({ ...RELEASED, mutations: [] });
  for (const [options, message] of [
    [{ ledgers: { [CURRENT]: other } }, "upgrade changed the schedule ledger"],
    [{ ledgers: { [CURRENT]: stored(RELEASED), [KEPT]: stored(RELEASED) } }, "ledger copy exists before the first start"],
    [{ starts: [{ [CURRENT]: stored(MIGRATED) }, {}] }, "schedule ledger is missing"],
    [{ starts: [{ ...first, [KEPT]: other }, {}] }, "ledger copy differs from the released ledger"],
    [{ starts: [first, { [CURRENT]: stored({ ...MIGRATED, schedules: [] }) }] }, "candidate restart changed the schedule ledger"],
    [{ starts: [first, { [KEPT]: reordered }] }, "candidate restart changed the ledger copy"],
    [{ read: { body: "x" } }, "later record did not survive the restart"],
    [{ rows: 0 }, "later record did not survive the restart"],
  ]) await assert.rejects(run(options), refused(message));
});

test("an installation without a ledger starts with an empty one and gets no copy", async () => {
  const empty = stored({ format: 3, schedules: [], executions: [] }), run = options => startWithoutLedger(candidateInstallation({ ledgers: {}, starts: [{ [CURRENT]: empty }], ...options }).ctx, {});
  await run({});
  await assert.rejects(run({ ledgers: { [KEPT]: empty } }), refused("installation that never ran has a schedule ledger"));
  await assert.rejects(run({ starts: [{ [CURRENT]: stored(MIGRATED) }] }), refused("candidate started another ledger than an empty one"));
  await assert.rejects(run({ starts: [{ [CURRENT]: empty, [KEPT]: empty }] }), refused("candidate kept a copy of a ledger that never existed"));
});

/** Writes the bundle of a project with one thread, as the release exports it. */
async function writeBundle(directory, body) {
  const snapshot = { project: { id: "_old" }, ...Object.fromEntries([...RECORDS, "history"].map(key => [key, []])), threads: [{ id: "thread", body }] }, data = JSON.stringify(snapshot);
  const counts = Object.fromEntries([...RECORDS, "history"].map(key => [key, snapshot[key].length]));
  await mkdir(directory);
  await writeFile(join(directory, "project.json"), data);
  await writeFile(join(directory, "manifest.json"), JSON.stringify({ projectId: "_old", formatVersion: 1, schemaVersion: 49, data: { size: Buffer.byteLength(data), sha256: digest(data) }, attachments: [], counts }));
}

/** One return with a released installation in memory. The options say where it departs from a correct one. */
async function returned(context, { ledger = { from: "source", name: KEPT }, later = "later", body = "body", restored = null, overview = overviewOf("forbidden", "forbidden"), after = null, laterStatus = 1, laterRows = 0, before } = {}) {
  const area = await realpath(await mkdtemp(join(tmpdir(), "wtc-repair-")));
  context.after(() => rm(area, { recursive: true, force: true }));
  await writeBundle(join(area, "seeded"), "body");
  const files = new Map(restored ? [[CURRENT, restored]] : []), calls = [], instance = { name: "back" };
  const database = { prepare: sql => ({ all: () => [], get: () => ({ n: sql.includes("knowledge_threads") ? laterRows : sql.includes("WHERE") ? 0 : 1 }) }) };
  const hash = "f".repeat(64), fence = { trusted: true, code: "security_fence_current", changed: true, quarantined: true, schemaVersion: 49 };
  const commands = {
    "backup restore": () => ({ status: 0, stdout: "Backup restored.\n", stderr: "" }),
    "auth status": () => ({ status: 1, stdout: "", stderr: `${FENCE_REFUSED}\n` }),
    "auth fence": args => answer(args[2] === "inspect" ? { code: "security_fence_recovery_required", trusted: false, establishmentAllowed: false, schemaVersion: 49, preflight: hash } : fence),
    "auth token": () => answer({ token: "installation" }),
    "identity recover-owner": () => answer({ token: "owner" }),
    "backup export-project": async args => { await writeBundle(args[3], body); return answer({}); },
    "knowledge thread": (args, env) => {
      assert.equal(env.WORKTREE_CONTROL_KNOWLEDGE_TOKEN, "installation");
      const { projectId, threadId } = JSON.parse(args[3]);
      assert.equal(projectId, "_old");
      return threadId === "thread" ? answer({ id: "thread" }) : answer({ code: "not_found", id: threadId }, laterStatus);
    },
  };
  const ctx = {
    root: area, instance: async () => instance,
    run: async (pkg, at, args, env) => { assert.deepEqual([pkg, at], ["0.2.0", instance]); const name = args.slice(0, 2).join(" "); calls.push(name); return commands[name](args, env); },
    read: async (_, query) => query(database),
    readLedger: async (_, name) => files.get(name) ?? null,
    copyLedger: async (from, to, name) => { calls.push("copy"); assert.deepEqual([from, to, name], ["source", instance, ledger.name]); files.set(CURRENT, stored(RELEASED)); },
    serve: async (pkg, _, args, action) => {
      calls.push("serve"); assert.deepEqual([pkg, args], ["0.2.0", []]);
      const value = await action({ url: "http://127.0.0.1:1" });
      if (after ?? !ledger) files.set(CURRENT, after ?? stored({ format: 2, schedules: [], executions: [], mutations: [], mutationGeneration: GENERATION }));
      return value;
    },
  };
  // No request leaves this process.
  const mocked = context.mock.method(globalThis, "fetch", async (url, { method, headers }) => {
    assert.deepEqual([url, method, headers.authorization], ["http://127.0.0.1:1/api/user-backups", "GET", "Bearer owner"]);
    return new Response(JSON.stringify(overview));
  });
  const seed = { oldId: "_old", validId: "valid", bundle: await readBundle(join(area, "seeded")), overview: OVERVIEW };
  try { return { ...await returnFromRepair(ctx, "back", { path: "/backup" }, { area, before: before ?? databaseContents(database), seed, seeded, ledger, later }), calls }; }
  finally { mocked.mock.restore(); }
}

test("a return restores, resumes, exports and puts the ledger back before its only start", async context => {
  const { overview, restoreMs, calls } = await returned(context);
  assert.equal(overview.schedules.length, 2);
  assert.equal(Number.isInteger(restoreMs), true);
  assert.deepEqual(calls, ["backup restore", "auth status", "auth fence", "auth fence", "auth token", "backup export-project", "identity recover-owner", "copy", "serve", "knowledge thread", "knowledge thread"]);
  // Before the candidate wrote anything there is no later record to look for.
  assert.equal((await returned(context, { later: null })).calls.filter(name => name === "knowledge thread").length, 1);
});

test("a return without a ledger copies nothing and lists no schedule", async context => {
  const none = { ...OVERVIEW, schedules: [] };
  assert.equal((await returned(context, { ledger: null, later: null, overview: none })).calls.includes("copy"), false);
  await assert.rejects(returned(context, { ledger: null, later: null }), /^Error: archive: /);
  await assert.rejects(returned(context, { ledger: null, later: null, overview: none, after: stored(RELEASED) }), refused("returned installation invented a schedule"));
});

test("a return that differs from the state before the repair is refused", async context => {
  for (const [options, message] of [
    [{ before: {} }, "restored database differs from the one before the repair"],
    [{ restored: stored(RELEASED) }, "a restore brought back a schedule ledger"],
    [{ body: "other" }, "returned project differs from the one before the repair"],
    [{ laterStatus: 0 }, "returned installation answers for a later record"],
    [{ laterRows: 1 }, "returned database holds a later record"],
    [{ after: stored({ ...RELEASED, mutations: [] }) }, "returned installation changed the schedule ledger"],
  ]) await assert.rejects(returned(context, options), refused(message));
  // The seed's own check: a schedule that would run again is not a safe return.
  await assert.rejects(returned(context, { overview: OVERVIEW }), /^Error: archive: /);
});

test("another baseline is refused before anything is used", async () => {
  for (const baseline of ["0.1.0", "0.1.1", "candidate", undefined]) await assert.rejects(checkRepair({}, baseline), refused("unsupported repair baseline"));
});
