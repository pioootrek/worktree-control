// The authentication mode of a 0.2.0 installation is the operator's own: the upgrade keeps `open` and `token`, with the
// installation token or without one, and takes no decision to convert them. The candidate then serves exactly the callers
// that mode admits. Only installed CLIs write; every failure is fixed text and never holds a credential or an answer.
// Each installation also meets the candidate's ordinary commands. They are refused before the upgrade and work after it.
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { checkOrdinaryRefusals, checkOrdinaryStarts } from "./package-cutover-ordinary.mjs";
import { upgrade } from "./package-cutover-upgrade.mjs";

const BASELINE = "0.2.0", SCHEMA = 49;
const REQUEST_MS = 20_000;
/** The candidate's own ceiling for one answer of an operation. */
const RESPONSE_BYTES = 256 * 1024;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}$/;
/** The two kinds of credential a release issues: for the installation, and for an owner or an agent. */
const INSTALLATION = /^wsi_([0-9a-f-]{36})_[0-9a-f]{64}$/, IDENTITY = /^wts_[0-9a-f-]{36}_[0-9a-f]{64}$/;
const PLAN_DIRECTORY = "data/state.sqlite3.upgrade/";
const CONVERSION = "convert_legacy_authentication";

const text = value => typeof value === "string" && value.length > 0;
const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);

/** One finding about the conversion decision, as the candidate prints it: the whole body, word for word. */
const decisionRefusal = problem => ({
  code: "upgrade_decisions_invalid",
  error: "upgrade_decisions_invalid: The operator decisions are malformed, conflicting, not allowed at this target or name no such row; no plan was written. Next step: upgrade inspect.",
  nextStep: "upgrade inspect",
  details: { findings: [{ table: "decisions", id: "convertLegacyTo", problem }], count: 1, truncated: false },
});
/**
 * The installations. `stored` says whether a token is stored, in `open` mode a dormant one. `refused` is a conversion the
 * operator asks for before the real plan: of a mode that is not legacy, and to a mode no conversion leads to.
 */
const CASES = Object.freeze([
  { name: "open-dormant", mode: "open", stored: true, refused: null },
  { name: "open-bare", mode: "open", stored: false, refused: { to: "open", body: decisionRefusal("a legacy installation is converted only to \"token\"") } },
  { name: "token", mode: "token", stored: true, refused: { to: "token", body: decisionRefusal("the stored authentication mode is token, not legacy; remove this decision") } },
]);

/** `session.describe` of a served candidate. The credential, the address and the answer stay here. */
async function describeSession(url, credential) {
  let status, chunks = [], bytes = 0;
  try {
    const response = await fetch(`${url}/api/operations/session.describe`, {
      method: "POST", redirect: "error", signal: AbortSignal.timeout(REQUEST_MS), body: "{}",
      headers: { "content-type": "application/json", ...(credential === null ? {} : { authorization: `Bearer ${credential}` }) },
    });
    ({ status } = response);
    for await (const chunk of response.body ?? []) {
      bytes += chunk.byteLength;
      // Leaving the loop cancels the rest.
      if (bytes > RESPONSE_BYTES) { chunks = null; break; }
      chunks.push(chunk);
    }
  } catch { throw new Error("archive: session check got no answer"); }
  check(chunks !== null, "session check was answered with too much");
  return { status, body: parse(Buffer.concat(chunks).toString("utf8"), "session check was answered without JSON") };
}

/**
 * Checks who the candidate served at `url` takes for the installation. `mode` is `token` with the installation token as
 * `accepted`, or `open` with null, where a request without a credential is the installation's. Every credential in
 * `rejected` must be refused for the reason of its kind and mode, and in `token` mode so must a request without one.
 */
export async function checkSession(url, mode, accepted, rejected) {
  check(typeof url === "string" && LOOPBACK.test(url), "session check needs a loopback address");
  check(mode === "token" ? INSTALLATION.test(accepted) : mode === "open" && accepted === null, "session check has no accepted caller for its mode");
  check(Array.isArray(rejected) && rejected.every(each => typeof each === "string" && each !== accepted && (INSTALLATION.test(each) || IDENTITY.test(each))), "session check has an unusable rejected credential");

  const { status, body } = await describeSession(url, accepted);
  check(status === 200, `${mode} session was not served to its caller`);
  check(body?.mode === mode && body.listener === "api", `${mode} session has another mode or listener`);
  check(isDeepStrictEqual(body.actor, { kind: "installation", accountId: null }) && body.fullAuthority === true, `${mode} session has another actor`);

  const refuse = async (credential, reason, subject) => {
    const answer = await describeSession(url, credential);
    check(answer.status === 401, `${mode} session did not refuse ${subject}`);
    same(answer.body, { error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } }, `${mode} session refused ${subject} differently`);
  };
  if (mode === "token") await refuse(null, "credential_required", "a missing credential");
  for (const credential of rejected) {
    const installation = INSTALLATION.test(credential);
    // Open mode takes no credential at all. In token mode one of the right kind is compared, and any other kind is not.
    await refuse(credential, mode === "open" ? "credential_in_open_mode" : installation ? "invalid_credential" : "credential_not_accepted_here",
      installation ? "another installation token" : "an identity credential");
  }
}

/** The stored policy as the database holds it: its exact text and the time of its last change. */
const storedPolicy = (ctx, instance) => ctx.read(instance, db => db.prepare("SELECT value_json, updated_at FROM controller_settings WHERE key = 'authentication'").all());

/** The seed is what its name says: the chosen mode, and no token or exactly the one that was issued. */
export function checkSeededPolicy(rows, { mode, stored }, token) {
  check(Array.isArray(rows) && rows.length === 1 && text(rows[0]?.value_json) && text(rows[0].updated_at), "released installation has no authentication policy");
  const policy = parse(rows[0].value_json, "released authentication policy is unreadable");
  same(Object.keys(policy ?? {}).sort(), ["generation", "mode", "token"], "released authentication policy has other fields");
  check(policy.mode === mode && Number.isSafeInteger(policy.generation), "released installation has another authentication mode");
  if (!stored) { check(policy.token === null, "released installation stores an unexpected token"); return; }
  check(policy.token?.id === INSTALLATION.exec(token)?.[1] && policy.token.verifierHash === createHash("sha256").update(token).digest("hex"), "released installation stores another token");
}

/**
 * An installation of 0.2.0 in the mode of its case, stopped. Returns its two credentials; `token` is null without one.
 * `releaseReady` is how long its last start took to become ready, in milliseconds and without the stop.
 */
async function seedMode(ctx, instance, { mode, stored }) {
  const run = async (step, args, env) => {
    const { status, stdout } = await ctx.run(BASELINE, instance, args, env);
    check(status === 0, `modes seed ${step} failed`);
    return parse(stdout, `modes seed ${step} returned no JSON`);
  };
  let releaseReady;
  const start = async () => {
    const begun = performance.now();
    await ctx.serve(BASELINE, instance, [], async () => { releaseReady = Math.round(performance.now() - begun); });
  };
  const owner = (await run("owner bootstrap", ["identity", "bootstrap-owner"]))?.token;
  check(IDENTITY.test(owner), "modes seed has no owner session");
  await run("project creation", ["identity", "create-knowledge-project", "--name", "Modes"], { WORKTREE_CONTROL_OWNER_TOKEN: owner });
  let token = null;
  if (stored) {
    token = (await run("installation token", ["auth", "token", "generate"]))?.token;
    check(INSTALLATION.test(token), "modes seed has no installation token");
    await start();
  }
  if (mode === "open") {
    check((await run("mode selection", ["auth", "mode", "set", "open"]))?.mode === "open", "modes seed did not select the open mode");
    await start();
  }
  return { owner, token, releaseReady };
}

/** The candidate refuses to convert a kept mode. It writes no plan and changes no file. */
export async function checkDecisionRefused(ctx, instance, { to, body }) {
  let file;
  try {
    file = join(await mkdtemp(join(ctx.root, "decisions-")), "decisions.json");
    await writeFile(file, JSON.stringify({ convertLegacyTo: to }), { mode: 0o600, flag: "wx" });
  } catch { throw new Error("archive: conversion decision file could not be created"); }
  const before = await ctx.files(instance);
  check(!Object.keys(before).some(path => path.startsWith(PLAN_DIRECTORY)), "installation has an upgrade plan before its inspection");
  const { status, stdout, stderr } = await ctx.run("candidate", instance, ["upgrade", "inspect", "--decisions", file]);
  check(status === 1 && stdout === "", "candidate did not refuse the conversion decision");
  same(parse(stderr.trimEnd().split("\n").at(-1), "refused conversion decision returned no JSON"), body, "candidate refused the conversion decision differently");
  same(await ctx.files(instance), before, "refused conversion decision changed the installation");
}

/** What the operator approves: the printed and the stored review keep this mode, no act converts it, and one line says so. */
export function checkKept(plan, payload, { mode, stored }) {
  same(plan.review?.authentication, { policy: "keep", mode, tokenStored: stored }, "candidate reviews another authentication policy");
  same(payload.review, plan.review, "candidate plan file holds another review");
  same([plan.decisions?.authentication, payload.decisions?.authentication], [{}, {}], "candidate plan holds an authentication decision");
  check(Array.isArray(payload.acts) && payload.acts.every(act => text(act?.kind) && act.kind !== CONVERSION), "candidate plan converts the authentication mode");
  check(Array.isArray(plan.acts) && plan.acts.filter(line => line === `Kept unchanged: the authentication mode ${mode} and ${stored ? "the installation token" : "the absence of an installation token"}.`).length === 1,
    "candidate does not tell the operator what it keeps");
}

/** Returns what the run covered: counters, booleans, timings and the schema number only. */
export async function checkModes(ctx, baseline) {
  check(baseline === BASELINE, "unsupported modes baseline");
  const applyMs = {}, ms = {};
  let refusedDecisions = 0, refusedCredentials = 0;
  for (const each of CASES) {
    const instance = await ctx.instance(each.name), { owner, token, releaseReady } = await seedMode(ctx, instance, each);
    const before = await storedPolicy(ctx, instance);
    checkSeededPolicy(before, each, token);
    const refusals = await checkOrdinaryRefusals(ctx, instance);
    if (each.refused) { await checkDecisionRefused(ctx, instance, each.refused); refusedDecisions += 1; }

    applyMs[each.name] = (await upgrade(ctx, instance, SCHEMA, null, (plan, payload) => checkKept(plan, payload, each))).applyMs;
    same(await storedPolicy(ctx, instance), before, "upgrade changed the authentication policy");

    // Both are refused by their kind alone, so this says nothing about a revocation. A dormant token is refused, not ignored.
    const open = each.mode === "open", rejected = [owner, ...(open && token !== null ? [token] : [])];
    const starts = await checkOrdinaryStarts(ctx, instance, each.mode, url => checkSession(url, each.mode, open ? null : token, rejected));
    refusedCredentials += rejected.length;
    ms[each.name] = { releaseReady, ...refusals, ...starts };
    same(await storedPolicy(ctx, instance), before, "candidate start changed the authentication policy");
  }
  return { sourceSchema: SCHEMA, keptPolicies: CASES.length, refusedDecisions, refusedCredentials, missingCredentialRefused: true, dormantTokenRefused: true, applyMs, ms };
}
