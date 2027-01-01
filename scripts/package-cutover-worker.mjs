// A 0.2.0 broker and the worker it provisioned, each taken to the candidate on its own. The two installations share
// nothing but the principal ID that the released provision command takes. The upgrade ends the released worker token and
// grants, the removed commands bring neither back, and the worker counts again only once the broker registers it. No
// worker process, listener or remote request takes part, so this case shows a registration and never a remote execution.
// Only installed CLIs write. Every failure is fixed text and never holds a credential, an identifier or an answer.
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { checkSession } from "./package-cutover-modes.mjs";
import { refusedWith } from "./package-cutover-return.mjs";
import { upgrade } from "./package-cutover-upgrade.mjs";
// Static named imports make a missing step fail when the entry loads this case, before any download or install.
import { verifyWorkerPlan } from "./package-cutover-worker-plan.mjs";
import { seedWorker } from "./package-cutover-worker-seed.mjs";
import { snapshotWorker, verifyWorkerState } from "./package-cutover-worker-state.mjs";

const BASELINE = "0.2.0", SCHEMA = 49;
/** The one preset that the release provisioned and the candidate registers again. */
const PRESET = "node:test";
/** Names the one registration, so that its repetition is answered from the stored result. */
const REGISTRATION_KEY = "cutover-worker-register";
/** Longer than any field of a seed. */
const TEXT_LENGTH = 4_096;
const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** What a seed returns. The pair agrees on the first list and on nothing of the second. */
const SHARED = ["workerId", "workerName", "workerPrincipalId", "remoteId"];
const OWN = ["registrationId", "ownerId", "ownerToken", "installationToken", "provisionFile"];
/** Only the broker issues a worker credential. */
const ISSUED = ["workerToken", "credentialId"];
/** The candidate's whole answers to the two removed commands. */
const PROVISION_REMOVED = "remote-verification provision was removed. Use: worker register PROJECT_ID --worker ID --name NAME --preset ID";
const REVOKE_REMOVED = "remote-verification revoke-token was removed: workers have no tokens of their own. Use: account token-revoke ACCOUNT_ID TOKEN_ID (better-auth mode), or auth token rotate (token mode)";
/** The whole answer to the withdrawal of a worker that nobody has registered. */
const UNAVAILABLE = Object.freeze({ error: { category: "conflict", status: 409, reason: "worker_unavailable", retry: "none", effect: "not_started" } });

const text = value => typeof value === "string" && value.length > 0 && value.length <= TEXT_LENGTH;
const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);

/** Runs inside `ctx.read` on the candidate's schema and counts the registrations that the installation has recorded. */
export const registrationEvents = db => db.prepare("SELECT count(*) FROM controller_audit_events WHERE event_type = 'remote.worker_registered'").pluck().get();

/** One broker and its worker agree on the worker, its principal and the remote project, and are two installations. */
function checkSeeds(broker, worker) {
  check([broker, worker].every(seed => [...SHARED, ...OWN].every(key => text(seed?.[key]))) && ISSUED.every(key => text(broker[key])), "worker seed is incomplete");
  check(ISSUED.every(key => worker[key] === null), "worker installation holds a worker credential");
  check(SHARED.every(key => broker[key] === worker[key]), "worker seeds do not describe one worker");
  check(OWN.every(key => broker[key] !== worker[key]), "worker seeds are not two installations");
}

/** Every planned project is new, and the upgrades of the two installations have none in common. */
function checkMappings(mappings) {
  const projects = mappings.flatMap(mapping => [mapping?.remoteProjectId, mapping?.localProjectId]);
  check(projects.every(id => typeof id === "string" && UUID.test(id)), "worker upgrade plan names no new projects");
  check(new Set(projects).size === projects.length, "worker upgrade plans share a project");
}

/** Upgrades one stopped installation without a decision. Returns the two projects of its plan and how long the apply took. */
async function upgradeInstallation(ctx, steps, instance, seed) {
  let mapping = null;
  // The upgrade waits for this callback before it applies, so the callback waits for the verification.
  const { applyMs } = await steps.upgrade(ctx, instance, SCHEMA, null, async (plan, payload) => { mapping = await steps.verifyWorkerPlan(plan, payload, seed) ?? null; });
  check(mapping !== null, "worker upgrade plan was not verified");
  check(Number.isSafeInteger(applyMs) && applyMs >= 0, "worker upgrade reported no duration");
  return { mapping, applyMs };
}

/**
 * An operator of the release would repeat these two with the same file and credential, under the former owner session.
 * The stopped candidate refuses both by name and changes no file. Returns how many commands it refused.
 */
async function checkRemovedCommands(ctx, instance, { provisionFile, credentialId, ownerToken }) {
  const removed = [[["provision", "--file", provisionFile], PROVISION_REMOVED], [["revoke-token", "--credential-id", credentialId], REVOKE_REMOVED]];
  const before = await ctx.files(instance);
  for (const [args, answer] of removed) {
    const result = await ctx.run("candidate", instance, ["remote-verification", ...args], { WORKTREE_CONTROL_OWNER_TOKEN: ownerToken });
    check(refusedWith(answer)(result), "candidate did not refuse a removed worker command");
    same(await ctx.files(instance), before, "removed worker command changed the installation");
  }
  return removed.length;
}

/**
 * Registers the old worker ID on the served broker for the project that the plan gave its remote project. Before that
 * there is nothing to withdraw. The repetition under the same key must return the stored answer.
 */
async function registerWorker(ctx, instance, { workerId, workerName }, projectId) {
  const register = options => ctx.run("candidate", instance, ["worker", "register", projectId, "--worker", workerId, "--name", workerName, ...options]);

  const { status, stdout, stderr } = await register(["--no-presets"]);
  check(status === 1 && stdout === "", "candidate did not refuse to withdraw an unregistered worker");
  same(parse(stderr.trimEnd().split("\n").at(-1), "refused worker withdrawal returned no JSON"), UNAVAILABLE, "candidate refused the worker withdrawal differently");

  const expected = { workerId, name: workerName, projectId, presetIds: [PRESET], accountId: null, generation: 1 };
  for (const name of ["registration", "registration replay"]) {
    const answer = await register(["--preset", PRESET, "--idempotency-key", REGISTRATION_KEY]);
    check(answer.status === 0, `candidate worker ${name} failed`);
    same(parse(answer.stdout, `candidate worker ${name} returned no JSON`), expected, `candidate worker ${name} has another result`);
  }
}

/** The whole case with the given steps, which only a test replaces. Both upgrades are verified before the broker registers anything. */
export async function proveWorker(ctx, steps) {
  const broker = await ctx.instance("broker"), worker = await ctx.instance("worker");
  const brokerSeed = await steps.seedWorker(ctx, broker);
  check(text(brokerSeed?.workerPrincipalId), "worker seed is incomplete");
  const workerSeed = await steps.seedWorker(ctx, worker, brokerSeed.workerPrincipalId);
  checkSeeds(brokerSeed, workerSeed);
  const brokerSnapshot = await steps.snapshotWorker(ctx, broker, brokerSeed), workerSnapshot = await steps.snapshotWorker(ctx, worker, workerSeed);

  const upgradedBroker = await upgradeInstallation(ctx, steps, broker, brokerSeed), upgradedWorker = await upgradeInstallation(ctx, steps, worker, workerSeed);
  checkMappings([upgradedBroker.mapping, upgradedWorker.mapping]);
  const verifyBroker = registered => steps.verifyWorkerState(ctx, broker, brokerSeed, brokerSnapshot, upgradedBroker.mapping, registered);
  const verifyWorker = () => steps.verifyWorkerState(ctx, worker, workerSeed, workerSnapshot, upgradedWorker.mapping, false);
  // The stored revocations are checked here. The sessions below refuse a former credential for its kind alone.
  await verifyBroker(false);
  await verifyWorker();
  const registrations = async expected => same([await ctx.read(broker, registrationEvents), await ctx.read(worker, registrationEvents)], expected, "installations recorded other worker registrations");
  await registrations([0, 0]);
  const removedCommandsRefused = await checkRemovedCommands(ctx, broker, brokerSeed);

  const workerRejected = [workerSeed.ownerToken], brokerRejected = [brokerSeed.ownerToken, brokerSeed.workerToken];
  await ctx.serve("candidate", worker, [], ({ url }) => steps.checkSession(url, "token", workerSeed.installationToken, workerRejected));
  await ctx.serve("candidate", broker, [], async ({ url }) => {
    await steps.checkSession(url, "token", brokerSeed.installationToken, brokerRejected);
    await registerWorker(ctx, broker, brokerSeed, upgradedBroker.mapping.remoteProjectId);
  });
  await verifyBroker(true);
  // The broker's registration reaches no other installation, and the worker side needs none of its own.
  await verifyWorker();
  // Two equal answers left one event, so the second one was a replay, and the refused withdrawal left none.
  await registrations([1, 0]);

  return {
    sourceSchema: SCHEMA, installations: 2, applyMs: { broker: upgradedBroker.applyMs, worker: upgradedWorker.applyMs },
    workerCredentialRevoked: true, removedCommandsRefused, tokenSessions: 2, credentialsRefusedByKind: workerRejected.length + brokerRejected.length,
    unregisteredWithdrawalRefused: true, brokerRegistrations: 1, workerRegistrations: 0, registrationReplayed: true, generation: 1,
  };
}

/** Returns what the run covered, as counters, booleans, timings and the schema number only. */
export async function checkWorker(ctx, baseline) {
  check(baseline === BASELINE, "unsupported worker baseline");
  return proveWorker(ctx, { seedWorker, snapshotWorker, upgrade, verifyWorkerPlan, verifyWorkerState, checkSession });
}
