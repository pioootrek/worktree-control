import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { lstat, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { reportableCoverage } from "./package-cutover-baselines.mjs";
import { transitionSteps } from "./package-cutover-manifest.mjs";
import { checkDecisionRefused, checkKept, checkModes, checkSeededPolicy, checkSession } from "./package-cutover-modes.mjs";
import { canonical } from "./package-cutover-upgrade.mjs";

const sha256 = value => createHash("sha256").update(value).digest("hex");
/** A failure with exactly this text, which the report may carry as it is. */
const refused = message => error => { assert.equal(error.message, `archive: ${message}`); assert.equal(safeFailure(error), error.message); return true; };

const ADDRESS = "http://127.0.0.1:4321", UUID = "00000000-0000-4000-8000-000000000000";
const TOKEN = `wsi_${UUID}_${"a".repeat(64)}`, OTHER = `wsi_${UUID}_${"b".repeat(64)}`, OWNER = `wts_${UUID}_${"c".repeat(64)}`, AGENT = `wts_${UUID}_${"d".repeat(64)}`;
const policyOf = (mode, token) => ({ mode, token: token && { id: UUID, prefix: `wsi_${UUID}`, verifierHash: sha256(token), createdAt: "2027-01-01T00:00:00.000Z" }, generation: token ? 1 : 0 });
const rowsOf = policy => [{ value_json: JSON.stringify(policy), updated_at: "2027-01-01T00:00:00.000Z" }];

const refusal = reason => ({ status: 401, body: { error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } } });
const DESCRIPTION = { actor: { kind: "installation", accountId: null }, mode: "token", listener: "api", fullAuthority: true, installationPermissions: [], projects: [], projectsTruncated: false };
/** What the candidate answers to a credential, in the mode and with the token of a stored policy. */
function answerOf({ mode, token }, credential) {
  const served = { status: 200, body: { ...DESCRIPTION, mode } };
  if (mode === "open") return credential === null ? served : refusal("credential_in_open_mode");
  if (credential === null) return refusal("credential_required");
  if (credential.startsWith("wts_")) return refusal("credential_not_accepted_here");
  return sha256(credential) === token.verifierHash ? served : refusal("invalid_credential");
}
/** Puts `respond(credential)` in place of the network while `action` runs, and returns the credentials that were presented. */
async function served(context, respond, action) {
  const presented = [];
  // No request leaves this process.
  const mocked = context.mock.method(globalThis, "fetch", async (url, { method, redirect, signal, headers, body }) => {
    assert.deepEqual([url, method, redirect, body, headers["content-type"]], [`${ADDRESS}/api/operations/session.describe`, "POST", "error", "{}", "application/json"]);
    assert.ok(signal instanceof AbortSignal);
    const credential = headers.authorization?.replace(/^Bearer /, "") ?? null;
    presented.push(credential);
    const answer = respond(credential);
    return new Response(typeof answer.body === "string" ? answer.body : JSON.stringify(answer.body), { status: answer.status });
  });
  try { await action(); return presented; } finally { mocked.mock.restore(); }
}

test("token mode serves the installation token alone and tells the other credentials apart", async context => {
  const policy = policyOf("token", TOKEN), respond = credential => answerOf(policy, credential);
  assert.deepEqual(await served(context, respond, () => checkSession(ADDRESS, "token", TOKEN, [OWNER, AGENT, OTHER])), [TOKEN, null, OWNER, AGENT, OTHER]);
  assert.deepEqual(await served(context, respond, () => checkSession(ADDRESS, "token", TOKEN, [])), [TOKEN, null]);
});

test("open mode serves a request without a credential and refuses every credential", async context => {
  const policy = policyOf("open", TOKEN), respond = credential => answerOf(policy, credential);
  assert.deepEqual(await served(context, respond, () => checkSession(ADDRESS, "open", null, [TOKEN, OWNER])), [null, TOKEN, OWNER]);
  assert.deepEqual(await served(context, respond, () => checkSession(ADDRESS, "open", null, [])), [null]);
});

test("a session of another caller, mode or listener is refused", async context => {
  const attempt = change => served(context, () => ({ status: 200, body: { ...DESCRIPTION, ...change } }), () => checkSession(ADDRESS, "token", TOKEN, []));
  for (const change of [{ mode: "open" }, { listener: "mcp" }]) await assert.rejects(attempt(change), refused("token session has another mode or listener"));
  for (const change of [{ actor: { kind: "operator", accountId: null } }, { actor: { kind: "installation", accountId: "x" } }, { actor: null }, { fullAuthority: false }]) {
    await assert.rejects(attempt(change), refused("token session has another actor"));
  }
  await assert.rejects(served(context, () => ({ status: 200, body: null }), () => checkSession(ADDRESS, "token", TOKEN, [])), refused("token session has another mode or listener"));
  await assert.rejects(served(context, () => refusal("invalid_credential"), () => checkSession(ADDRESS, "token", TOKEN, [])), refused("token session was not served to its caller"));
});

test("a credential that is served, or refused for another reason, fails with its kind and never its value", async context => {
  const attempt = (mode, accepted, rejected, at, answer) => {
    const policy = policyOf(mode, TOKEN);
    return served(context, credential => credential === at ? answer : answerOf(policy, credential), () => checkSession(ADDRESS, mode, accepted, rejected));
  };
  const description = { status: 200, body: DESCRIPTION };
  for (const [mode, accepted, rejected, subject] of [["token", TOKEN, null, "a missing credential"], ["token", TOKEN, AGENT, "an identity credential"], ["token", TOKEN, OTHER, "another installation token"],
    ["open", null, TOKEN, "another installation token"], ["open", null, OWNER, "an identity credential"]]) {
    const list = rejected === null ? [] : [rejected];
    await assert.rejects(attempt(mode, accepted, list, rejected, description), refused(`${mode} session did not refuse ${subject}`));
    for (const answer of [refusal("unknown_mode"), { status: 401, body: { ...refusal("credential_required").body, more: 1 } }]) {
      await assert.rejects(attempt(mode, accepted, list, rejected, answer), refused(`${mode} session refused ${subject} differently`));
    }
  }
});

test("an answer that is missing, too long or not JSON is a fixed failure", async context => {
  const attempt = respond => served(context, respond, () => checkSession(ADDRESS, "token", TOKEN, []));
  await assert.rejects(attempt(() => { throw new Error(`connect ${ADDRESS} ${TOKEN}`); }), refused("session check got no answer"));
  await assert.rejects(attempt(() => ({ status: 200, body: `"${"x".repeat(256 * 1024)}"` })), refused("session check was answered with too much"));
  await assert.rejects(attempt(() => ({ status: 200, body: `<p>${TOKEN}</p>` })), refused("session check was answered without JSON"));
});

test("unusable arguments are refused before any request", async context => {
  const attempt = async (...args) => { assert.deepEqual(await served(context, () => assert.fail("no request expected"), () => assert.rejects(checkSession(...args.slice(0, 4)), refused(args[4]))), []); };
  for (const url of [undefined, "http://example.test:80", "http://127.0.0.1", "https://127.0.0.1:4321", `${ADDRESS}/`, "http://127.0.0.1:1@example.test"]) await attempt(url, "open", null, [], "session check needs a loopback address");
  for (const [mode, accepted] of [["token", null], ["token", AGENT], ["open", TOKEN], ["open", undefined], ["better-auth", null], ["better-auth", AGENT]]) {
    await attempt(ADDRESS, mode, accepted, [], "session check has no accepted caller for its mode");
  }
  for (const rejected of [undefined, AGENT, [null], [""], ["plain"], [`${AGENT}\n`], [TOKEN]]) await attempt(ADDRESS, "token", TOKEN, rejected, "session check has an unusable rejected credential");
});

test("the seeded policy is the chosen mode with exactly the issued token or none", () => {
  const dormant = { mode: "open", stored: true }, bare = { mode: "open", stored: false };
  checkSeededPolicy(rowsOf(policyOf("open", TOKEN)), dormant, TOKEN);
  checkSeededPolicy(rowsOf(policyOf("token", TOKEN)), { mode: "token", stored: true }, TOKEN);
  checkSeededPolicy(rowsOf(policyOf("open", null)), bare, null);
  for (const [rows, each, token, message] of [
    [[], bare, null, "released installation has no authentication policy"],
    [[{ value_json: null, updated_at: "x" }], bare, null, "released installation has no authentication policy"],
    [[{ value_json: "{", updated_at: "x" }], bare, null, "released authentication policy is unreadable"],
    [rowsOf(null), bare, null, "released authentication policy has other fields"],
    [rowsOf({ ...policyOf("token", null), requiresTokenGeneration: true }), { mode: "token", stored: false }, null, "released authentication policy has other fields"],
    [rowsOf(policyOf("legacy", null)), bare, null, "released installation has another authentication mode"],
    [rowsOf({ ...policyOf("open", null), generation: "0" }), bare, null, "released installation has another authentication mode"],
    [rowsOf(policyOf("open", TOKEN)), bare, null, "released installation stores an unexpected token"],
    [rowsOf(policyOf("open", null)), dormant, TOKEN, "released installation stores another token"],
    [rowsOf(policyOf("open", OTHER)), dormant, TOKEN, "released installation stores another token"],
  ]) assert.throws(() => checkSeededPolicy(rows, each, token), refused(message));
});

const line = (mode, stored) => `Kept unchanged: the authentication mode ${mode} and ${stored ? "the installation token" : "the absence of an installation token"}.`;
/** What the candidate prints and stores for a kept mode. */
function proposal(mode, stored) {
  const review = { mapping: {}, authentication: { policy: "keep", mode, tokenStored: stored } }, decisions = { mapping: {}, authentication: {} };
  // Two documents: a change of one must not reach the other through a shared object.
  return { plan: structuredClone({ decisions, review, acts: ["Another line.", line(mode, stored)] }), payload: structuredClone({ decisions, review, acts: [{ kind: "grant_admin", payload: {} }] }) };
}

test("a plan is approved only when it keeps the mode, in its review, its acts and its words", () => {
  const each = { mode: "open", stored: true }, attempt = change => () => { const made = structuredClone(proposal("open", true)); change(made); checkKept(made.plan, made.payload, each); };
  attempt(() => {})();
  checkKept(...Object.values(proposal("open", false)), { mode: "open", stored: false });
  for (const [change, message] of [
    [({ plan }) => { plan.review.authentication.mode = "token"; }, "candidate reviews another authentication policy"],
    [({ plan }) => { plan.review.authentication.tokenStored = false; }, "candidate reviews another authentication policy"],
    [({ plan }) => { plan.review.authentication = { policy: "convert", generation: 1, clearsToken: true }; }, "candidate reviews another authentication policy"],
    [({ plan }) => { delete plan.review; }, "candidate reviews another authentication policy"],
    [({ payload }) => { payload.review.authentication.mode = "token"; }, "candidate plan file holds another review"],
    [({ plan }) => { plan.decisions.authentication = { convertLegacyTo: "token" }; }, "candidate plan holds an authentication decision"],
    [({ payload }) => { payload.decisions.authentication = { convertLegacyTo: "token" }; }, "candidate plan holds an authentication decision"],
    [({ payload }) => { payload.acts.push({ kind: "convert_legacy_authentication", payload: {} }); }, "candidate plan converts the authentication mode"],
    [({ payload }) => { payload.acts = null; }, "candidate plan converts the authentication mode"],
    [({ plan }) => { plan.acts[1] = line("open", false); }, "candidate does not tell the operator what it keeps"],
    [({ plan }) => { plan.acts.push(line("open", true)); }, "candidate does not tell the operator what it keeps"],
  ]) assert.throws(attempt(change), refused(message));
});

const PROBLEMS = { token: "the stored authentication mode is token, not legacy; remove this decision", open: "a legacy installation is converted only to \"token\"" };
const refusedDecision = to => ({ code: "upgrade_decisions_invalid", nextStep: "upgrade inspect",
  error: "upgrade_decisions_invalid: The operator decisions are malformed, conflicting, not allowed at this target or name no such row; no plan was written. Next step: upgrade inspect.",
  details: { findings: [{ table: "decisions", id: "convertLegacyTo", problem: PROBLEMS[to] }], count: 1, truncated: false } });
async function temporary(context) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-modes-")));
  context.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

test("a refused conversion leaves no plan and no changed file", async context => {
  const root = await temporary(context), body = refusedDecision("token"), instance = {};
  const attempt = ({ files = [{ "data/state.sqlite3": "1" }, { "data/state.sqlite3": "1" }], ...output }) => {
    const states = [...files];
    return checkDecisionRefused({ root, files: async () => states.shift(), run: async (pkg, at, args) => {
      assert.deepEqual([pkg, at, args.slice(0, 3), args.length], ["candidate", instance, ["upgrade", "inspect", "--decisions"], 4]);
      assert.deepEqual(JSON.parse(await readFile(args[3], "utf8")), { convertLegacyTo: "token" });
      assert.deepEqual([(await lstat(args[3])).mode & 0o777, (await lstat(dirname(args[3]))).mode & 0o777, dirname(dirname(args[3]))], [0o600, 0o700, root]);
      return { status: 1, stdout: "", stderr: `a warning\n${JSON.stringify(body)}\n`, ...output };
    } }, instance, { to: "token", body });
  };
  await attempt({});
  const plan = { "data/state.sqlite3": "1", "data/state.sqlite3.upgrade/plan.json": "2" };
  for (const [change, message] of [
    [{ files: [plan, plan] }, "installation has an upgrade plan before its inspection"],
    [{ status: 0 }, "candidate did not refuse the conversion decision"],
    [{ status: 2 }, "candidate did not refuse the conversion decision"],
    [{ stdout: "{}" }, "candidate did not refuse the conversion decision"],
    [{ stderr: "" }, "refused conversion decision returned no JSON"],
    [{ stderr: JSON.stringify({ ...body, code: "upgrade_invalid_input" }) }, "candidate refused the conversion decision differently"],
    [{ stderr: JSON.stringify({ ...body, state: "upgrade_needed" }) }, "candidate refused the conversion decision differently"],
    [{ stderr: JSON.stringify(refusedDecision("open")) }, "candidate refused the conversion decision differently"],
    [{ files: [{ "data/state.sqlite3": "1" }, plan] }, "refused conversion decision changed the installation"],
    [{ files: [{ "data/state.sqlite3": "1" }, { "data/state.sqlite3": "2" }] }, "refused conversion decision changed the installation"],
  ]) await assert.rejects(attempt(change), refused(message));
});

/** What every ordinary command of the candidate prints on a 0.2.0 database. */
const UPGRADE_REQUIRED = { code: "upgrade_required", nextStep: "upgrade inspect", state: "upgrade_needed",
  error: "upgrade_required: This database requires an explicit offline upgrade before ordinary access. Next step: upgrade inspect." };
const locksOf = instance => [join(instance.data, "state.sqlite3.owner.lock"), join(instance.state, "controller.lock")];
const CURRENT = { code: "security_fence_current", trusted: true, establishmentAllowed: false, schemaVersion: 49, nextStep: "upgrade inspect" };
/**
 * Runs the whole case against released and candidate installations in memory, with real plan files and backup trees.
 * `onPlan`, `onApply` and `onStart` get one installation at their point, to depart from what a correct candidate does.
 * `onEnd` does so when an ordinary command or start of the candidate has ended, with the name of that step and its answer.
 * `calls` also holds what ran before a failure. Time passes only where the fixture says so.
 */
async function modes(context, { onPlan = () => {}, onApply = () => {}, onStart = () => {}, onEnd = () => {}, calls = [] } = {}) {
  const root = await temporary(context);
  let running = null, clock = 0;
  const upgradeRequired = () => ({ status: 1, stdout: "", stderr: `a warning\n${JSON.stringify(UPGRADE_REQUIRED)}\n` });
  const ok = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  const planFile = instance => join(instance.data, "state.sqlite3.upgrade", "plan.json");
  const released = {
    "identity bootstrap-owner": () => ok({ token: OWNER }),
    "identity create-knowledge-project": (_, __, env) => { assert.deepEqual(env, { WORKTREE_CONTROL_OWNER_TOKEN: OWNER }); return ok({ project: {} }); },
    "auth token": instance => { instance.policy = policyOf(instance.policy.mode, TOKEN); return ok({ token: TOKEN }); },
    "auth mode": (instance, args) => { instance.policy = { ...instance.policy, mode: args[3] }; return ok({ mode: args[3] }); },
  };
  const candidate = {
    "auth fence": () => ok(CURRENT),
    "auth status": (instance, args, env) => {
      assert.deepEqual([args, env], [["auth", "status"], undefined]);
      clock += instance.applied ? 5 : 4;
      if (!instance.applied) return upgradeRequired();
      const { mode, token, generation } = instance.policy;
      return ok({ mode, activeMode: null, configuredMode: mode, restartRequired: false, token: token && { id: token.id, prefix: token.prefix, createdAt: token.createdAt }, generation });
    },
    "session describe": (instance, args, env) => {
      assert.deepEqual([args, env, instance.applied], [["session", "describe"], undefined, null]);
      clock += 6;
      return upgradeRequired();
    },
    "upgrade inspect": async (instance, args) => {
      if (args.length === 4) return { status: 1, stdout: "", stderr: JSON.stringify(refusedDecision(JSON.parse(await readFile(args[3], "utf8")).convertLegacyTo)) };
      if (instance.applied) return ok({ state: "current", nextStep: "none", schemaVersion: 64, target: 64, marker: "complete", appliedPlan: instance.applied });
      const made = structuredClone(proposal(instance.policy.mode, instance.policy.token !== null));
      onPlan(instance, made);
      const payload = { kind: "worktree-control/upgrade-plan", format: 2, source: 49, target: 64, steps: transitionSteps(49), ...made.payload };
      instance.planHash = sha256(canonical(payload));
      await mkdir(dirname(planFile(instance)), { mode: 0o700 });
      await writeFile(planFile(instance), JSON.stringify({ payload, sha256: instance.planHash }));
      return ok({ state: "upgrade_needed", nextStep: "upgrade apply", schemaVersion: 49, target: 64, marker: "absent", appliedPlan: null, planHash: instance.planHash, ...made.plan });
    },
    "upgrade apply": async (instance, args) => {
      const backup = join(args.at(-1), `pre-upgrade-v49-${UUID}`), bytes = "database";
      await mkdir(backup, { mode: 0o700 });
      await writeFile(join(backup, "state.sqlite3"), bytes);
      await writeFile(join(backup, "manifest.json"), JSON.stringify({ formatVersion: 1, database: { file: "state.sqlite3", size: bytes.length, sha256: sha256(bytes), schemaVersion: 49 } }));
      await rm(planFile(instance));
      instance.applied = instance.planHash;
      clock += 7;
      onApply(instance);
      return ok({ state: "current", alreadyApplied: false, planHash: instance.planHash, backup, planRemoved: true, schemaVersion: 64 });
    },
  };
  const ctx = {
    root,
    instance: async name => {
      const base = join(root, "instances", name);
      const instance = { name, data: join(base, "data"), state: join(base, "state"), policy: policyOf("token", null), applied: null, starts: 0 };
      for (const directory of [instance.data, instance.state]) await mkdir(directory, { recursive: true, mode: 0o700 });
      await writeFile(join(instance.data, "state.sqlite3"), "");
      return instance;
    },
    run: async (pkg, instance, args, env) => {
      const command = args.slice(0, 2).join(" ");
      calls.push(`${instance.name} ${pkg} ${command}${args.includes("--decisions") ? " refused" : ""}`);
      const answer = await ({ "0.2.0": released, candidate })[pkg][command](instance, args, env);
      if (pkg === "candidate" && ["auth status", "session describe"].includes(command)) await onEnd(instance, command, answer);
      return answer;
    },
    refuseCandidateStart: async (instance, ...more) => {
      assert.deepEqual([more, running, instance.applied], [[], null, null]);
      calls.push(`${instance.name} candidate refused start`);
      clock += 3;
      const answer = upgradeRequired();
      await onEnd(instance, "refused start", answer);
      return answer;
    },
    // Like the runtime, neither is possible beside a controller.
    read: async (instance, query) => { assert.equal(running, null); return query({ prepare: () => ({ all: () => rowsOf(instance.policy) }) }); },
    files: async instance => { assert.equal(running, null); return { "data/state.sqlite3": sha256(JSON.stringify(instance.policy)) }; },
    serve: async (pkg, instance, extra, action) => {
      assert.deepEqual(extra, []);
      calls.push(`${instance.name} ${pkg} start`);
      if (pkg === "candidate") onStart(instance);
      running = instance;
      // Every start of an installation takes longer than the one before it, and a stop takes longer than any start.
      instance.starts += 1;
      clock += 10 * instance.starts;
      for (const lock of locksOf(instance)) await writeFile(lock, "1", { flag: "wx" });
      let result;
      try { result = await action({ port: 4321, url: ADDRESS }); } finally {
        for (const lock of locksOf(instance)) await rm(lock);
        clock += 1_000;
        running = null;
      }
      if (pkg === "candidate") await onEnd(instance, "start", null);
      return result;
    },
  };
  let value;
  const timed = context.mock.method(performance, "now", () => clock);
  try {
    const presented = await served(context, credential => { clock += 500; return answerOf(running.policy, credential); }, async () => { value = await checkModes(ctx, "0.2.0"); });
    return { value, calls, presented };
  } finally { timed.mock.restore(); }
}

test("the three installations keep their policy, and the candidate serves each in its mode", async context => {
  const { value, calls, presented } = await modes(context), { applyMs, ms, ...counters } = reportableCoverage(value);
  assert.deepEqual(counters, { sourceSchema: 49, keptPolicies: 3, refusedDecisions: 2, refusedCredentials: 4, missingCredentialRefused: true, dormantTokenRefused: true });
  assert.deepEqual(applyMs, { "open-dormant": 7, "open-bare": 7, token: 7 });
  // Only the last start of the release counts. No time holds a stop or the session checks.
  const entry = { refusedStart: 3, refusedStatus: 4, refusedDescribe: 6, currentStatus: 5 };
  assert.deepEqual(ms, {
    "open-dormant": { releaseReady: 20, ...entry, candidateReady: 30, candidateRestart: 40 },
    "open-bare": { releaseReady: 10, ...entry, candidateReady: 20, candidateRestart: 30 },
    token: { releaseReady: 10, ...entry, candidateReady: 20, candidateRestart: 30 },
  });
  // Even when every number is the longest time a command may take, 1000 of 2000 characters stay free for the rest of the report.
  assert.ok(JSON.stringify(value, (_, each) => typeof each === "number" ? 120_000 : each).length < 1_000);
  const of = name => calls.filter(call => call.startsWith(`${name} `)).map(call => call.slice(name.length + 1));
  const seeded = ["0.2.0 identity bootstrap-owner", "0.2.0 identity create-knowledge-project"];
  const entered = ["candidate refused start", "candidate auth status", "candidate session describe"];
  const upgraded = ["candidate auth fence", "candidate upgrade inspect", "candidate upgrade apply", "candidate upgrade inspect", "candidate start", "candidate auth status", "candidate start"];
  assert.deepEqual(of("open-dormant"), [...seeded, "0.2.0 auth token", "0.2.0 start", "0.2.0 auth mode", "0.2.0 start", ...entered, ...upgraded]);
  assert.deepEqual(of("open-bare"), [...seeded, "0.2.0 auth mode", "0.2.0 start", ...entered, "candidate upgrade inspect refused", ...upgraded]);
  assert.deepEqual(of("token"), [...seeded, "0.2.0 auth token", "0.2.0 start", ...entered, "candidate upgrade inspect refused", ...upgraded]);
  assert.deepEqual(presented, [null, OWNER, TOKEN, null, OWNER, TOKEN, null, OWNER]);
});

test("a policy that the plan, the upgrade or a start changes stops the case", async context => {
  const at = (name, change) => (instance, made) => { if (instance.name === name) change(instance, made); };
  const applied = [];
  await assert.rejects(modes(context, { onPlan: at("open-dormant", (_, { plan, payload }) => { plan.review.authentication.mode = payload.review.authentication.mode = "token"; }), onApply: ({ name }) => applied.push(name) }),
    refused("candidate reviews another authentication policy"));
  assert.deepEqual(applied, []);
  await assert.rejects(modes(context, { onApply: at("open-dormant", instance => { instance.policy = policyOf("open", null); }) }), refused("upgrade changed the authentication policy"));
  await assert.rejects(modes(context, { onApply: at("token", instance => { instance.policy = { ...instance.policy, generation: 2 }; }) }), refused("upgrade changed the authentication policy"));
  // The sessions are still served as before; only the stored policy shows the change.
  await assert.rejects(modes(context, { onStart: at("open-bare", instance => { instance.policy = policyOf("open", TOKEN); }) }), refused("candidate start changed the authentication policy"));
  await assert.rejects(modes(context, { onStart: at("open-bare", instance => { instance.policy = policyOf("token", TOKEN); }) }), refused("open session was not served to its caller"));
});

test("a wrong ordinary command or start ends the case at that step", async context => {
  const { calls: whole } = await modes(context), name = "open-bare";
  /** Departs from a correct candidate at the `nth` end of `step`, and expects a reportable failure and no later call. */
  const attempt = async (step, nth, change, expected = error => { assert.equal(safeFailure(error), error.message); return true; }) => {
    const calls = [];
    let seen = 0;
    await assert.rejects(modes(context, { calls, onEnd: async (instance, at, answer) => {
      if (instance.name === name && at === step && ++seen === nth) await change(answer, instance);
    } }), expected);
    assert.equal(seen, nth);
    const ends = whole.flatMap((call, index) => call === `${name} candidate ${step}` ? [index] : []);
    assert.deepEqual(calls, whole.slice(0, ends[nth - 1] + 1));
  };
  const thrown = () => { throw new Error("archive: controller was not ready in time"); };
  const lockLeft = index => (_, instance) => writeFile(locksOf(instance)[index], "1");
  const printed = change => answer => { answer.stderr = `${JSON.stringify({ ...UPGRADE_REQUIRED, ...change })}\n`; };

  for (const step of ["refused start", "auth status", "session describe"]) {
    for (const change of [thrown, lockLeft(0), lockLeft(1), printed({ code: "upgrade_invalid_input" }), printed({ more: OWNER }),
      answer => { answer.status = 0; }, answer => { answer.status = 2; }, answer => { answer.stdout = OWNER; }, answer => { answer.stderr = OWNER; },
      (_, instance) => { instance.policy = { ...instance.policy, generation: 1 }; }]) await attempt(step, 1, change);
  }
  for (const nth of [1, 2]) for (const change of [thrown, lockLeft(0), lockLeft(1)]) await attempt("start", nth, change);
  for (const change of [thrown, lockLeft(0), lockLeft(1), answer => { answer.status = 1; }, answer => { answer.stdout = OWNER; },
    answer => { answer.stdout = JSON.stringify({ ...JSON.parse(answer.stdout), configuredMode: "token" }); }]) await attempt("auth status", 2, change);
  // The mode stays as it was, so only the comparison after the last start can tell.
  await attempt("start", 2, (_, instance) => { instance.policy = { ...instance.policy, generation: 1 }; }, refused("candidate start changed the authentication policy"));
});

test("another baseline is refused before anything is used", async () => {
  for (const baseline of ["0.1.0", "0.1.1", "candidate", undefined]) await assert.rejects(checkModes({}, baseline), refused("unsupported modes baseline"));
});
