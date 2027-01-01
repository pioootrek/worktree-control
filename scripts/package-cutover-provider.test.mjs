import { test } from "node:test";
import assert from "node:assert/strict";
import { appendFile, chmod, mkdir, mkdtemp, open, readdir, readFile, realpath, rm, stat, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { setImmediate as turn } from "node:timers/promises";
import { fileURLToPath, pathToFileURL } from "node:url";
import { safeFailure } from "./package-archive-baselines.mjs";
import { reportableCoverage } from "./package-cutover-baselines.mjs";
import { checkProvider, proveProvider } from "./package-cutover-provider.mjs";

const ORIGIN = "https://controller.test", SECRET = Buffer.alloc(32, 7).toString("base64url"), OTHER_SECRET = Buffer.alloc(32, 8).toString("base64url");
const SEED = { owner: { id: "owner-id" }, human: { id: "human-id" }, agent: { id: "agent-id" } };
const COOKIES = { owner: "owner-cookie", human: "human-cookie" }, NEW_ID = "new-id";
// The two released sign-ins happened at different times, which the session checks need as they were before the upgrade.
const SNAPSHOT = { opaque: true, authenticatedAt: { owner: 1_700_000_000_000, human: 1_700_000_060_000 } };
const SESSIONS = { ownerCookie: 200, humanCookie: 401, freshLogins: 3, rejectedTokens: 3 };
const ok = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
const refusal = code => ({ status: 1, stdout: "", stderr: `a warning\n${JSON.stringify({ code, error: "Existing signing material must be preserved." })}\n` });

/**
 * Runs the case on a stand-in for the runtime, the CLI and the other steps. `edits` changes the result of a labelled step;
 * an edit also gets the configuration's writer. Returns the coverage or the safe failure, with the steps in their order.
 */
async function run(t, edits = {}, change = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-provider-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const entries = { releasedEntry: join(root, "released", "dist/index.js"), candidateEntry: join(root, "candidate", "dist/index.js"), ...change.entries?.(root) };
  const labels = [], file = join(root, "instance", "authentication-provider.json"), instance = { data: dirname(file) };
  const url = "http://127.0.0.1:4321";
  let running = false, enrollment = null;
  await mkdir(instance.data, { mode: 0o700 });
  const write = async value => { await writeFile(file, JSON.stringify(value), { mode: 0o600 }); await chmod(file, 0o600); };
  const current = async () => JSON.parse(await readFile(file, "utf8"));
  const step = async (label, value) => { labels.push(label); return edits[label] ? edits[label](value, { write, current, file }) : value; };

  const commands = {
    async "auth provider configure"(input) {
      const { module, origin, signingSecret } = input;
      assert.deepEqual([module, origin, Object.keys(signingSecret), running], [entries.candidateEntry, ORIGIN, ["kind"], false]);
      if (signingSecret.kind === "generate") return step("generate", refusal("configuration_secret_preservation_required"));
      assert.equal(signingSecret.kind, "preserve");
      await write({ ...await current(), entry: pathToFileURL(module).href });
      return step("preserve", ok({ configured: true, configurationRestartRequired: false }));
    },
    "auth provider status": () => step(running ? "served status" : "stopped status", ok({
      configuration: "valid", activeMode: running ? "better-auth" : null, configuredMode: "better-auth", modeRestartRequired: false,
      maintenance: running ? "ready" : "not_loaded", configurationRestartRequired: false,
      recovery: { password: "protected-local", factors: "preserve-by-default", reset: running ? "supported" : "not_loaded" }, productionAccountModeAvailable: running,
    })),
    "account create human": () => step("create", ok({ account: { accountId: NEW_ID, kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false } })),
    async [`account enroll ${NEW_ID}`](input) {
      assert.deepEqual(Object.keys(input), ["email", "name", "password"]);
      assert.ok(input.password.length >= 12);
      enrollment = input;
      return step("enroll", ok({ accountId: NEW_ID, revision: "a".repeat(32) }));
    },
    [`account get ${NEW_ID}`]: () => step("get", ok({ account: { accountId: NEW_ID, kind: "human", status: "active", enrollment: "active", tokens: [], tokensTruncated: false,
      roles: { installation: [], projects: [] }, adminRevision: "0" } })),
  };
  const ctx = {
    root,
    async instance(name) { assert.equal(name, "provider"); return instance; },
    async run(pkg, on, args) {
      assert.deepEqual([pkg, on], ["candidate", instance]);
      const at = args.indexOf("--input-file");
      if (at < 0) return commands[args.join(" ")]();
      // Protected input is an argument only as the path of a private file.
      assert.equal(args.length, at + 2);
      assert.equal((await stat(args[at + 1])).mode & 0o777, 0o600);
      return commands[args.slice(0, at).join(" ")](JSON.parse(await readFile(args[at + 1], "utf8")));
    },
    async serve(pkg, on, extra, action) {
      assert.deepEqual([pkg, on, extra], ["candidate", instance, ["--public-url", ORIGIN]]);
      await step("start", null);
      running = true;
      try { return await action({ port: 4321, url }); } finally { running = false; await step("stop", null); }
    },
  };
  const steps = {
    async seedProvider(...args) {
      assert.deepEqual(args, [ctx, instance, entries.releasedEntry]);
      await write({ format: 1, providerId: "better-auth", entry: pathToFileURL(entries.releasedEntry).href, baseURL: `${ORIGIN}/api/auth`, secret: SECRET });
      return step("seed", SEED);
    },
    async releasedSessions(...args) { assert.deepEqual(args, [ctx, instance, SEED]); return step("released sessions", COOKIES); },
    async snapshotProvider(...args) { assert.deepEqual(args, [ctx, instance, SEED]); return step("snapshot", SNAPSHOT); },
    async upgrade(passed, on, schema, mapping, verify) {
      assert.deepEqual([passed, on, schema, mapping], [ctx, instance, 49, null]);
      // As in the real upgrade, nothing is applied before the callback has settled, and its failure ends the upgrade.
      if (!change.unverified) await verify("plan", "payload");
      return step("apply", { backup: join(root, "backup"), applyMs: 5 });
    },
    // Not async itself, so that an edit decides whether this verifier throws, returns or hands back a promise, which the case must await.
    verifyProviderPlan(...args) { assert.deepEqual(args, ["plan", "payload", SEED]); labels.push("plan"); return edits.plan?.(); },
    async verifyProviderUpgrade(...args) { assert.deepEqual(args, [ctx, instance, SEED, SNAPSHOT]); return step("verify", undefined); },
    async checkProviderSessions(...args) {
      assert.ok(running);
      assert.deepEqual(args, [url, SEED, COOKIES, { id: NEW_ID, email: enrollment.email, password: enrollment.password }, { owner: 1_700_000_000_000, human: 1_700_000_060_000 }]);
      assert.equal(args[4], SNAPSHOT.authenticatedAt);
      return step("sessions", SESSIONS);
    },
  };
  let value = null, message = null;
  try { value = await proveProvider(ctx, entries, steps); }
  catch (error) { if (error?.code === "ERR_ASSERTION") throw error; ({ message } = error); assert.equal(safeFailure(error), message); }
  assert.deepEqual((await readdir(root)).filter(name => name.startsWith("input-")), [], "protected input is removed in every case");
  return { value, message, labels };
}
/** The failure after one changed step, and the step at which the case stopped. */
async function failure(t, label, edit, change) {
  const { value, message, labels } = await run(t, { [label]: edit }, change);
  assert.equal(value, null);
  return [message, labels.at(-1)];
}
const answer = fields => ({ stdout }) => ok({ ...JSON.parse(stdout), ...fields });
const configured = fields => async (result, { write, current }) => { await write({ ...await current(), ...fields }); return result; };

test("only the released 0.2.0 is a baseline", async () => {
  for (const baseline of [undefined, null, "0.1.1", "0.2", "candidate"]) await assert.rejects(checkProvider({}, baseline, {}), { message: "archive: unsupported provider baseline" });
});

test("the module is replaced and a person enrolled after the upgrade and before the first start", async t => {
  const { value, message, labels } = await run(t);
  assert.equal(message, null);
  assert.deepEqual(labels, ["seed", "released sessions", "snapshot", "plan", "apply", "verify", "generate", "preserve", "stopped status", "create", "enroll", "get",
    "start", "served status", "sessions", "stop"]);
  assert.deepEqual(reportableCoverage(value), { sourceSchema: 49, applyMs: 5, configurationKept: true, regenerationRefused: true, secretPreserved: true, enrolledAccounts: 1, ...SESSIONS });
});

test("entries that are no two modules below the root are refused before anything runs", async t => {
  const outside = "archive: provider entry is not a module below the private root";
  for (const [entries, expected] of [
    [() => ({ candidateEntry: undefined }), outside], [() => ({ candidateEntry: "candidate/dist/index.js" }), outside],
    [root => ({ releasedEntry: join(dirname(root), "other/dist/index.js") }), outside], [root => ({ releasedEntry: `${root}/a/../released/dist/index.js` }), outside],
    [root => ({ releasedEntry: join(root, "candidate/dist/index.js") }), "archive: provider entries are one module"],
  ]) {
    const { message, labels } = await run(t, {}, { entries });
    assert.deepEqual([message, labels], [expected, []]);
  }
});

test("a configuration that the release, the upgrade, a refusal or a start leaves otherwise stops the case", async t => {
  const other = "archive: provider configuration names another module or origin";
  assert.deepEqual(await failure(t, "seed", configured({ baseURL: "https://other.test/api/auth" })), [other, "snapshot"]);
  assert.deepEqual(await failure(t, "seed", configured({ entry: "file:///other/dist/index.js" })), [other, "snapshot"]);
  assert.deepEqual(await failure(t, "seed", configured({ secret: "short" })), ["archive: provider configuration holds no signing secret", "snapshot"]);
  assert.deepEqual(await failure(t, "snapshot", async (value, { file }) => { await chmod(file, 0o644); return value; }), ["archive: provider configuration is not a private file of a valid size", "snapshot"]);
  assert.deepEqual(await failure(t, "snapshot", async (value, { file }) => { await rm(file); return value; }), ["archive: provider configuration is not a private file of a valid size", "snapshot"]);
  assert.deepEqual(await failure(t, "apply", configured({ secret: OTHER_SECRET })), ["archive: upgrade changed the provider configuration", "verify"]);
  assert.deepEqual(await failure(t, "generate", configured({ secret: OTHER_SECRET })), ["archive: refused signing secret changed the provider configuration", "generate"]);
  assert.deepEqual(await failure(t, "preserve", configured({ secret: OTHER_SECRET })), ["archive: provider replacement changed more than the module", "preserve"]);
  assert.deepEqual(await failure(t, "stop", configured({ secret: OTHER_SECRET })), ["archive: candidate start changed the provider configuration", "stop"]);
});

test("a configuration is read only within its bound, and one that changes while it is read is refused", async t => {
  const refused = "archive: provider configuration is not a private file of a valid size", bound = 8 * 1024;
  const padded = size => async (value, { file }) => { await appendFile(file, " ".repeat(size - (await stat(file)).size)); return value; };
  assert.equal((await run(t, { snapshot: padded(bound) })).message, null);
  assert.deepEqual(await failure(t, "snapshot", padded(bound + 1)), [refused, "snapshot"]);

  // The case reads through a file handle, so its class is where the file can change between the check and the read.
  const probe = await open(fileURLToPath(import.meta.url)), prototype = Object.getPrototypeOf(probe);
  await probe.close();
  const { stat: statOf, read: readOf } = prototype;
  // Added spaces keep the JSON valid, so only the size tells.
  for (const [alter, expected] of [[file => appendFile(file, " "), size => size + 1], [file => appendFile(file, " ".repeat(1024 * 1024)), size => size + 1], [file => truncate(file, 10), () => 10]]) {
    let size = null, received = 0;
    const mocks = [];
    const edit = (value, { file }) => {
      mocks.push(t.mock.method(prototype, "stat", async function (...args) {
        const result = await statOf.apply(this, args);
        ({ size } = result);
        await alter(file);
        return result;
      }), t.mock.method(prototype, "read", async function (...args) {
        const result = await readOf.apply(this, args);
        received += result.bytesRead;
        return result;
      }));
      return value;
    };
    try { assert.deepEqual(await failure(t, "snapshot", edit), [refused, "snapshot"]); } finally { for (const { mock } of mocks) mock.restore(); }
    assert.ok(size > 10 && size < bound);
    assert.equal(received, expected(size));
  }
});

test("a plan that is not approved is never applied, and one that was not checked ends the case", async t => {
  const refuse = () => { throw new Error("archive: another plan"); };
  // The second verifier fails only after its call has returned.
  for (const plan of [refuse, async () => { await turn(); refuse(); }]) {
    const { message, labels } = await run(t, { plan });
    assert.deepEqual([message, labels.at(-1)], ["archive: another plan", "plan"]);
  }
  let verified = false;
  const { message } = await run(t, { plan: async () => { await turn(); verified = true; }, apply: value => { assert.ok(verified, "applied before the verification settled"); return value; } });
  assert.equal(message, null);
  assert.equal((await run(t, {}, { unverified: true })).message, "archive: upgrade plan was not verified");
});

test("a new signing secret must be refused for its one reason", async t => {
  assert.deepEqual(await failure(t, "generate", () => ok({ configured: true, configurationRestartRequired: false })), ["archive: candidate did not refuse a new signing secret", "generate"]);
  assert.deepEqual(await failure(t, "generate", () => refusal("configuration_invalid")), ["archive: candidate refused a new signing secret differently", "generate"]);
  assert.deepEqual(await failure(t, "generate", value => ({ ...value, stderr: "/private/path" })), ["archive: refused signing secret returned no JSON", "generate"]);
});

test("another answer of the local administration stops the case before the first start", async t => {
  const cases = [
    ["preserve", () => refusal("configuration_invalid"), "candidate provider configuration failed"],
    ["preserve", answer({ configurationRestartRequired: true }), "candidate configured the provider differently"],
    ["stopped status", answer({ maintenance: "ready" }), "stopped candidate has another provider status"],
    ["create", () => ok({ account: { accountId: SEED.human.id } }), "candidate created no new account"],
    ["create", ({ stdout }) => ok({ account: { ...JSON.parse(stdout).account, kind: "agent" } }), "candidate created another account"],
    // What the released module answers.
    ["enroll", () => refusal("provider_unavailable"), "candidate account enrollment failed"],
    ["enroll", answer({ accountId: SEED.owner.id }), "candidate enrolled another account"],
    ["enroll", answer({ email: "x" }), "candidate enrolled another account"],
    ["get", ({ stdout }) => ok({ account: { ...JSON.parse(stdout).account, enrollment: "absent" } }), "enrolled account has another state"],
  ];
  for (const [label, edit, problem] of cases) assert.deepEqual(await failure(t, label, edit), [`archive: ${problem}`, label]);
});

test("a served candidate without its provider, and incomplete session checks, stop the case", async t => {
  assert.deepEqual(await failure(t, "served status", answer({ productionAccountModeAvailable: false })), ["archive: served candidate has another provider status", "stop"]);
  for (const ownerCookie of [500, 302, "200", undefined]) assert.equal((await failure(t, "sessions", value => ({ ...value, ownerCookie })))[0], "archive: released session has another outcome");
  for (const fields of [{ freshLogins: 2 }, { rejectedTokens: 0 }]) assert.equal((await failure(t, "sessions", value => ({ ...value, ...fields })))[0], "archive: session checks are incomplete");
  // Nothing else of that result reaches the report.
  assert.ok(!Object.hasOwn((await run(t, { sessions: value => ({ ...value, cookie: "private" }) })).value, "cookie"));
});
