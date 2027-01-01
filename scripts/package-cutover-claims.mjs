// Claims of a real 0.2.0 installation through the explicit upgrade: what was released before stays as it was, and every
// open claim, expired or live, is released by step 61 in its own name and at its own instant. The control is the same
// database after the release's own quarantine, which leaves the upgrade no claim to release. Only installed CLIs write;
// every failure is fixed text and never repeats a row, an identifier or a credential.
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { seedClaims } from "./package-cutover-claims-seed.mjs";
import { checkSession } from "./package-cutover-modes.mjs";
import { client, FENCE_REFUSED, readTree, refusedWith, treeDigests } from "./package-cutover-return.mjs";
import { backupDirectory, upgrade } from "./package-cutover-upgrade.mjs";

const BASELINE = "0.2.0", SCHEMA = 49;
const CUTOVER = "system:claim-cutover", HUMAN = "local-user";
/** More rows than the seed has in any table read here, so a surplus shows as a difference. */
const ROWS = 50;
/** The release takes the start and the end of a lease one after the other. */
const LEASE_SLACK_MS = 1_000;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, HASH = /^[0-9a-f]{64}$/;
const AGENT = /^agent:mcp:[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/**
 * The seven reservations by registration, oldest first. `seconds` is the lease of an agent, and a human one has none. `by`
 * and `event` are how 0.2.0 released it; an open one has neither. C was swept after its end, D ended and was not.
 */
const CLAIMS = Object.freeze({
  A: [{ by: HUMAN, event: "released" }, { by: HUMAN, event: "force_released" }],
  B: [{}],
  C: [{ seconds: 30, by: "system:expiry", event: "expired" }, { by: HUMAN, event: "released" }],
  D: [{ seconds: 30 }],
  E: [{ seconds: 1_800 }],
});
const NAMES = Object.keys(CLAIMS), TOTAL = 7, OPEN = 3;
const CREDENTIAL_KINDS = ["agent_token", "owner_session", "worker_token"];

const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
const instant = value => typeof value === "string" && INSTANT.test(value);

/** Runs inside `ctx.read`, on 49 and on the candidate's schema: every column of the rows whose fate the case follows. */
export function claimRecords(db) {
  const all = sql => db.prepare(`${sql} LIMIT ${ROWS}`).all().map(row => ({ ...row }));
  return {
    reservations: all("SELECT * FROM reservations ORDER BY created_at, rowid"),
    audits: all("SELECT * FROM audit_events WHERE event_type LIKE 'reservation.%' ORDER BY id"),
    credentials: all("SELECT * FROM principal_credentials ORDER BY id"),
    policy: all("SELECT value_json, updated_at FROM controller_settings WHERE key = 'authentication'"),
  };
}
/** Runs inside `ctx.read` after the upgrade: the instants the run recorded for itself, and the claims of the new model. */
export const cutoverFacts = db => ({
  released: db.prepare("SELECT applied_at FROM schema_migrations WHERE version = 61 AND name = 'claim-cutover'").pluck().get() ?? null,
  applied: db.prepare("SELECT changed_at FROM upgrade_marker WHERE state = 'complete'").pluck().get() ?? null,
  claimed: db.prepare("SELECT count(*) FROM registration_claim_slots WHERE claim_id IS NOT NULL").pluck().get(),
});
/** Runs inside `ctx.read` after the release's resume: the times of its quarantine events. */
export const quarantineInstants = db => db.prepare(`SELECT created_at FROM controller_audit_events WHERE event_type = 'authentication.security_quarantined' LIMIT ${ROWS}`).pluck().all();

/** One stored reservation is the one its place in the seed asks for. */
function checkReservation(row, { seconds, by }) {
  const agent = seconds !== undefined;
  check(typeof row.id === "string" && row.id !== "" && typeof row.worktree_path === "string" && row.reason === "synthetic" && instant(row.created_at), "seeded claim is incomplete");
  check(row.kind === (agent ? "agent" : "human") && (agent ? AGENT.test(row.owner) : row.owner === HUMAN), "seeded claim has another kind or owner");
  // Neither the installation token nor the local user binds a claim to a principal or to a provider's session.
  check(row.provider_bound === 0 && [row.principal_id, row.credential_id, row.request_fingerprint].every(value => value === null), "seeded claim is bound to an account");
  if (agent) {
    check(instant(row.expires_at) && instant(row.maximum_expires_at) && row.maximum_expires_at >= row.expires_at && HASH.test(row.token_hash)
      && typeof row.idempotency_key === "string" && row.idempotency_key !== "", "seeded agent claim has no lease");
    const beyond = Date.parse(row.expires_at) - Date.parse(row.created_at) - seconds * 1_000;
    check(beyond >= 0 && beyond <= LEASE_SLACK_MS, "seeded agent claim has another lifetime");
  } else check([row.expires_at, row.maximum_expires_at, row.token_hash, row.idempotency_key].every(value => value === null), "seeded human claim has a lease");
  if (by === undefined) check(row.released_at === null && row.released_by === null, "seeded open claim was released");
  else check(instant(row.released_at) && row.released_at >= row.created_at && row.released_by === by, "seeded claim was released differently");
}

/** At `at`, the unswept lease has ended and the long one has not. */
export function checkLeases(reservations, registrations, at) {
  const [swept, live] = ["D", "E"].map(name => reservations.find(row => row.project_id === registrations[name]));
  check(instant(at) && swept?.expires_at <= at, "unswept claim has not expired");
  check(live?.expires_at > at, "live claim has expired");
}

/**
 * What 0.2.0 stored: the seven reservations of `CLAIMS`, exactly the events that made them, and active credentials that
 * include the two the case follows.
 */
export function checkSeeded({ reservations, audits, credentials }, { registrations, owner, agent }, at) {
  check(isDeepStrictEqual(Object.keys(registrations).sort(), NAMES) && new Set(Object.values(registrations)).size === NAMES.length, "claims seed names other registrations");
  check(reservations.length === TOTAL, "seeded installation holds another number of claims");
  const events = [];
  for (const name of NAMES) {
    const project = registrations[name], rows = reservations.filter(row => row.project_id === project), expected = CLAIMS[name];
    check(rows.length === expected.length, "seeded registration holds another number of claims");
    for (const [index, row] of rows.entries()) {
      checkReservation(row, expected[index]);
      check(index === 0 || row.created_at >= rows[index - 1].released_at, "seeded claims of one registration overlap");
    }
    // A renewal would be one more event, so the lease is the one the claim began with.
    const written = rows.flatMap((row, index) => [
      { type: "reservation.acquired", actor: row.owner, details: { id: row.id, projectId: project, worktreePath: row.worktree_path, kind: row.kind, owner: row.owner,
        reason: row.reason, createdAt: row.created_at, expiresAt: row.expires_at, maximumExpiresAt: row.maximum_expires_at } },
      ...(row.released_at === null ? [] : [{ type: `reservation.${expected[index].event}`, actor: row.released_by, details: { id: row.id } }]),
    ]);
    same(audits.filter(row => row.project_id === project).map(row => ({ type: row.event_type, actor: row.actor, details: parse(row.details_json, "seeded claim event is unreadable") })), written, "seeded claims have other events");
    events.push(...written);
  }
  check(audits.length === events.length && audits.every(row => instant(row.created_at)), "seeded installation holds other claim events");
  const [expired] = reservations.filter(row => row.project_id === registrations.C);
  check(expired.released_at >= expired.expires_at, "swept claim was released before its end");
  checkLeases(reservations, registrations, at);

  check(credentials.length > 0 && credentials.every(row => row.status === "active" && row.revoked_at === null), "seeded installation holds a revoked credential");
  for (const [token, kind] of [[agent, "agent_token"], [owner, "owner_session"]]) {
    check(credentials.filter(row => row.kind === kind && token.startsWith(`${row.token_prefix}_`)).length === 1, "seeded credential is not stored");
  }
}

/**
 * What the operator approves with the hash, as `verifyPlan` of `upgrade`. `open` is the number of open claims, of the
 * seven, and `tokenStored` whether an installation token is stored; `credentials` are the stored rows.
 */
export function planCheck(registrations, { credentials }, { open, tokenStored }) {
  return (plan, payload) => {
    same([payload.review, payload.decisions], [plan.review, plan.decisions], "candidate plan file holds another review");
    const { authority, mapping, authentication } = plan.review ?? {}, released = TOTAL - open;
    same(authority?.reservations, { active: open, released, releases: open }, "candidate reviews other claims");
    same(authority.claimSlots, { active: 0, empty: 0, releases: 0 }, "candidate reviews a claim slot before its step");
    same(authority.credentials, CREDENTIAL_KINDS.map(kind => {
      const rows = credentials.filter(row => row.kind === kind), active = rows.filter(row => row.status === "active").length;
      return { kind, active, revoked: rows.length - active, revokedWithoutTime: 0, revokes: active };
    }), "candidate reviews other credentials");
    same(authentication, { policy: "keep", mode: "token", tokenStored }, "candidate reviews another authentication policy");

    check(Array.isArray(mapping?.registrations) && mapping.registrations.length === NAMES.length, "candidate reviews other registrations");
    for (const name of NAMES) {
      const inventory = mapping.registrations.find(row => row?.id === registrations[name])?.inventory;
      same([inventory?.reservations, inventory?.activeReservations, inventory?.vaultRecords, inventory?.testRuns],
        [CLAIMS[name].length, open === 0 ? 0 : CLAIMS[name].filter(({ by }) => by === undefined).length, 0, 0], "candidate inventory counts other claims");
    }

    // The stored acts are what apply executes, and the printed lines are what the operator reads.
    check(Array.isArray(payload.acts) && Array.isArray(plan.acts), "candidate plan has no acts");
    const act = kind => payload.acts.filter(each => each?.kind === kind).map(each => each.payload);
    same(act("release_running_work"), [{ reservations: "release_active", remoteRequests: ["pending", "assigned"], remoteAttempts: ["assigned", "preparing", "running"], testRuns: ["queued", "running"] }], "candidate plan releases other work");
    same(act("revoke_credentials"), [{ kinds: CREDENTIAL_KINDS }], "candidate plan revokes other credentials");
    check(act("convert_legacy_authentication").length === 0, "candidate plan converts the authentication mode");
    for (const line of [
      `Running work is interrupted: ${open} active claim(s) or reservation(s) released (${released} already released); 0 remote request(s) cancelled (pending 0, assigned 0); 0 remote attempt(s) set to cancel_requested (assigned 0, preparing 0, running 0).`,
      "Claim slots: 0 active claim(s) released (0 slot(s) already empty); every released slot advances its version, so no earlier claim is live afterwards.",
      `Kept unchanged: the authentication mode token and ${tokenStored ? "the installation token" : "the absence of an installation token"}.`,
    ]) check(plan.acts.filter(each => each === line).length === 1, "candidate does not tell the operator what happens to the claims");
  };
}

/** `after` is `before` with every active credential revoked at `at`, and nothing else in them changed. */
function checkRevoked(before, after, at) {
  same(after, before.map(row => row.status === "active" ? { ...row, status: "revoked", revoked_at: at } : row), "former credentials were not revoked as they were");
}

/**
 * The only changes an upgrade makes to these rows: step 61 releases the open claims in its name at the instant it records
 * as its own, and the acts revoke what was active. A claim released before keeps its time and its name, or lack of one.
 */
export function checkUpgraded(before, after, { released, applied, claimed }) {
  check(instant(released) && instant(applied), "upgraded database does not record its run");
  same(after.reservations, before.reservations.map(row => row.released_at === null ? { ...row, released_at: released, released_by: CUTOVER } : row), "upgrade changed the claims differently");
  same(after.audits, before.audits, "upgrade changed the claim events");
  same(after.policy, before.policy, "upgrade changed the authentication policy");
  checkRevoked(before.credentials, after.credentials, applied);
  check(claimed === 0, "upgraded database holds a live claim");
}

/** The release's quarantine: it closes every open claim at its instant and names nobody, and it ends every credential. */
export function checkQuarantined(before, after, instants) {
  check(instants.length === 1 && instant(instants[0]), "released quarantine recorded no single event");
  const [at] = instants;
  same(after.reservations, before.reservations.map(row => row.released_at === null ? { ...row, released_at: at } : row), "released quarantine changed the claims differently");
  same(after.audits, before.audits, "released quarantine changed the claim events");
  checkRevoked(before.credentials, after.credentials, at);
  const policy = rows => { check(rows.length === 1, "installation has no single authentication policy"); return parse(rows[0].value_json, "authentication policy is unreadable"); };
  same(policy(after.policy), { mode: "token", generation: policy(before.policy).generation + 1, token: null }, "released quarantine left another authentication policy");
}

/**
 * 0.2.0 restores its backup into a new instance and resumes its fence in token mode, which quarantines what came back. No
 * installation token is issued here, so the upgrade meets the quarantine's own state.
 */
export async function restoreQuarantined(ctx, name, tree, before) {
  const instance = await ctx.instance(name), old = client(ctx, BASELINE, instance);
  const { status, stdout } = await ctx.run(BASELINE, instance, ["backup", "restore", tree.path]);
  check(status === 0 && stdout.trim() === "Backup restored.", "released version did not restore the backup");
  same(await ctx.read(instance, claimRecords), before, "restored claims differ from those before the upgrade");

  check(refusedWith(FENCE_REFUSED)(await ctx.run(BASELINE, instance, ["auth", "status"])), "restored installation was not fenced");
  const fence = await old.json(["auth", "fence", "inspect"], "restored fence inspection");
  check(fence.code === "security_fence_recovery_required" && fence.trusted === false && fence.establishmentAllowed === false && fence.schemaVersion === SCHEMA && HASH.test(fence.preflight), "restored fence is not in its expected state");
  const resumed = await old.json(["auth", "fence", "resume", "--expect", fence.preflight, "--mode", "token"], "restored fence resume");
  check(resumed.code === "security_fence_current" && resumed.trusted === true && resumed.changed === true && resumed.quarantined === true && resumed.schemaVersion === SCHEMA, "restored fence was not resumed");

  const records = await ctx.read(instance, claimRecords);
  checkQuarantined(before, records, await ctx.read(instance, quarantineInstants));
  return { instance, records };
}

/** One upgrade of `instance` from `before`, with the reviewed plan and the stored result. */
async function upgradeClaims(ctx, instance, registrations, before, expected) {
  const { backup, applyMs } = await upgrade(ctx, instance, SCHEMA, null, planCheck(registrations, before, expected));
  const tree = await readTree(ctx, backup, SCHEMA), after = await ctx.read(instance, claimRecords), facts = await ctx.read(instance, cutoverFacts);
  checkUpgraded(before, after, facts);
  return { tree, after, facts, applyMs };
}

/** The candidate serves the installation to `accepted` only, and its start leaves the history of the claims alone. */
async function serveUpgraded(ctx, instance, { reservations, audits }, accepted, rejected) {
  await ctx.serve("candidate", instance, [], ({ url }) => checkSession(url, "token", accepted, rejected));
  const after = await ctx.read(instance, claimRecords);
  same([after.reservations, after.audits], [reservations, audits], "candidate start changed the released claims");
}

/** Returns what the run covered: counters, booleans, timings and the schema number only. */
export async function checkClaims(ctx, baseline) {
  check(baseline === BASELINE, "unsupported claims baseline");
  const source = await ctx.instance("claims"), started = performance.now();
  const seed = await seedClaims(ctx, source), { registrations, owner, agent, installation } = seed, seedMs = Math.round(performance.now() - started);
  const before = await ctx.read(source, claimRecords);
  checkSeeded(before, seed, new Date().toISOString());
  const released = join(await backupDirectory(ctx), "released");
  await client(ctx, BASELINE, source).json(["backup", "create", released], "released backup");
  const trees = [await readTree(ctx, released, SCHEMA)];

  const upgraded = await upgradeClaims(ctx, source, registrations, before, { open: OPEN, tokenStored: true });
  trees.push(upgraded.tree);
  // The upgrade released a claim that had ended and one that had not, and treated them alike.
  checkLeases(before.reservations, registrations, upgraded.facts.released);
  // The installation token is still the one 0.2.0 issued.
  await serveUpgraded(ctx, source, upgraded.after, installation, [owner, agent]);

  const control = await restoreQuarantined(ctx, "quarantined", trees[0], before);
  const resumed = await upgradeClaims(ctx, control.instance, registrations, control.records, { open: 0, tokenStored: false });
  trees.push(resumed.tree);
  const { token } = await client(ctx, "candidate", control.instance).json(["auth", "token", "generate"], "token after the quarantine");
  check(typeof token === "string" && token !== "" && token !== installation, "candidate issued no new installation token");
  await serveUpgraded(ctx, control.instance, resumed.after, token, [installation, owner, agent]);

  for (const tree of trees) same(await treeDigests(tree.path), tree.files, "a backup changed after it was taken");
  return {
    sourceSchema: SCHEMA, registrations: NAMES.length, claims: TOTAL, releasedBefore: TOTAL - OPEN, releasedByUpgrade: OPEN, claimEvents: before.audits.length,
    expiredUnsweptReleased: true, liveReleased: true, installationTokenKept: true, credentialsRevoked: before.credentials.length, credentialsRefused: 2,
    quarantined: { releasedBefore: TOTAL, releasedByUpgrade: 0, releasedWithoutName: OPEN, credentialsRefused: 3, applyMs: resumed.applyMs },
    backupsUnchanged: trees.length, seedMs, applyMs: upgraded.applyMs,
  };
}
