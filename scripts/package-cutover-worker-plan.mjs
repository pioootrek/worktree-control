// The plan of an installation where 0.2.0 provisioned a worker, before anything is applied. The broker issued the worker
// token and granted its owner as caller. The worker side imported the same worker and has neither. On both the remote
// project gets a project of its own, because nobody accepts its binding to the registration. The expectation is the whole
// review, every stored act and the lines on the worker, so an addition is refused as well. Every failure is fixed text
// without an identifier, a name or a credential.
import { isDeepStrictEqual } from "node:util";
import { check } from "./package-archive-compare.mjs";

const UUID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
/** The name both provision files give the remote project. The worker's name comes with the seed. */
const REMOTE_NAME = "Cutover remote";
const SEED_TEXT = 1_024;
/** The old grant tables in the order of their revocation. In three of them it also advances a revision. */
const GRANT_TABLES = ["knowledge_project_grants", "knowledge_role_bindings", "runtime_delegations", "runtime_human_memberships", "remote_principal_project_grants", "remote_worker_project_grants"];
const REVISED_TABLES = ["knowledge_role_bindings", "runtime_delegations", "runtime_human_memberships"];
const CREDENTIAL_KINDS = ["agent_token", "owner_session", "worker_token"];
const DOMAINS = ["accounts", "authentication", "authority", "importOrigins", "mapping", "operator"];
const IDLE = Object.freeze({
  reservations: { active: 0, released: 0, releases: 0 },
  claimSlots: { active: 0, empty: 0, releases: 0 },
  remoteRequests: { phases: { pending: 0, assigned: 0, completed: 0, cancelled: 0 }, cancels: 0 },
  remoteAttempts: { phases: { assigned: 0, preparing: 0, running: 0, succeeded: 0, failed: 0, cancel_requested: 0, cancelled: 0, uncertain: 0 }, cancels: 0 },
  testRuns: { queued: 0, running: 0, unfinishedSummaries: 0, interrupts: 0, trimmed: 0 },
});

const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
const text = value => typeof value === "string" && value.length > 0 && value.length <= SEED_TEXT;

/** Whether the seed is the broker's, which alone holds a worker token and its credential. */
function isBroker(seed) {
  const ids = [seed?.registrationId, seed?.remoteId, seed?.workerId, seed?.workerPrincipalId, seed?.ownerId];
  check(ids.every(text) && new Set(ids).size === ids.length && text(seed.workerName), "worker seed is incomplete");
  const issued = [seed.workerToken, seed.credentialId];
  check(issued.every(text) || issued.every(value => value === null), "worker seed has no single role");
  return seed.credentialId !== null;
}

/** What was released is revoked, by count, and there is no work the upgrade would interrupt. */
function checkAuthority(authority, { ownerId }, broker) {
  const { grantTables, credentialScopes, credentials, owners, admin, ...work } = authority ?? {};
  const grants = { remote_principal_project_grants: broker ? 1 : 0, remote_worker_project_grants: 1 }, active = { owner_session: 1, worker_token: broker ? 1 : 0 };
  same(grantTables, GRANT_TABLES.map(table => ({ table, rows: grants[table] ?? 0, alreadyRevoked: 0, revokes: grants[table] ?? 0, revisionAdvances: REVISED_TABLES.includes(table) })),
    "candidate reviews other old grants");
  same(credentials, CREDENTIAL_KINDS.map(kind => ({ kind, active: active[kind] ?? 0, revoked: 0, revokedWithoutTime: 0, revokes: active[kind] ?? 0 })), "candidate reviews other credentials");
  const none = { active: 0, revoked: 0, missing: 0 };
  same(credentialScopes, { rows: 0, inert: 0, credentials: { before: none, after: none } }, "candidate reviews a credential scope");
  same(work, IDLE, "candidate reviews work in flight");
  same([owners, admin], [[{ id: ownerId, status: "active" }], { decision: "grant", accountId: ownerId }], "candidate reviews another owner");
}

/** The registration and the remote identity each get a new project, and the binding between them stays unaccepted. */
function checkMapping(mapping, { registrationId, remoteId, workerId, workerName }) {
  const { registrations, remoteIdentities, newProjects, ...others } = mapping ?? {};
  check([registrations, remoteIdentities, newProjects].every(Array.isArray), "candidate mapping review is unreadable");
  const [registration] = registrations, [identity] = remoteIdentities;
  check(registrations.length === 1 && registration?.id === registrationId, "candidate reviews other registrations");
  check(remoteIdentities.length === 1 && identity?.id === remoteId, "candidate reviews other remote identities");

  const localProjectId = registration.outcome?.projectId, remoteProjectId = identity.outcome?.projectId;
  check([localProjectId, remoteProjectId].every(id => typeof id === "string" && UUID.test(id)) && new Set([localProjectId, remoteProjectId, registrationId, remoteId]).size === 4,
    "candidate does not give each subject a project of its own");
  const outcome = projectId => ({ projectId, basis: "created_project", created: true, existing: false });
  // The seed does not tell the name of its registration or how many environment profiles the release gave it.
  const { name, inventory } = registration, environmentProfiles = inventory?.environmentProfiles;
  check(text(name) && Number.isSafeInteger(environmentProfiles) && environmentProfiles >= 0, "candidate review of the registration is unreadable");
  same(registration, { id: registrationId, name, incarnation: 0, outcome: outcome(localProjectId), link: null, nomination: null,
    inventory: { vaultRecords: 0, reservations: 0, activeReservations: 0, testRuns: 0, environmentProfiles } }, "candidate maps the registration differently");
  const { bindings, ...remote } = identity;
  same(bindings, [{ workerId, workerName, workerStatus: "active", workerPrincipalStatus: "active", registrationId, revoked: false, accepted: false }], "candidate reviews another worker binding");
  same(remote, { id: remoteId, name: REMOTE_NAME, status: "active", incarnation: 0, outcome: outcome(remoteProjectId), nomination: null, inventory: { requests: 0, attempts: 0 } },
    "candidate maps the remote identity differently");

  // The review lists the new projects by their random identifiers.
  const created = (id, from, createdFor, members) => ({ id, name: from, naming: "copied", sourceLength: from.length, createdFor, ...members });
  const expected = [
    created(localProjectId, name, { kind: "registration", id: registrationId }, { registrations: [registrationId], remoteIdentities: [] }),
    created(remoteProjectId, REMOTE_NAME, { kind: "remote_identity", id: remoteId }, { registrations: [], remoteIdentities: [remoteId] }),
  ];
  same(newProjects, localProjectId < remoteProjectId ? expected : expected.reverse(), "candidate creates other projects");
  same(others, { projects: [], untouchedProjects: 0 }, "candidate reviews an existing project");
  return { localProjectId, remoteProjectId, name };
}

/** The stored acts are what apply executes, all of them and in their order. */
function checkActs(acts, { registrationId, remoteId, ownerId }, { localProjectId, remoteProjectId, name }) {
  check(Array.isArray(acts), "candidate plan has no acts");
  const mapped = [
    { kind: "create_project", payload: { projectId: localProjectId, name } },
    { kind: "create_project", payload: { projectId: remoteProjectId, name: REMOTE_NAME } },
    { kind: "attach_registration", payload: { registrationId, projectId: localProjectId, basis: "created_project" } },
    { kind: "map_remote_identity", payload: { remoteIdentityId: remoteId, projectId: remoteProjectId, basis: "created_project" } },
  ];
  same(acts.slice(0, mapped.length), mapped, "candidate plan has other mapping acts");
  same(acts.slice(mapped.length), [
    { kind: "revoke_old_grants", payload: { tables: GRANT_TABLES } },
    { kind: "revoke_credentials", payload: { kinds: CREDENTIAL_KINDS } },
    { kind: "release_running_work", payload: { reservations: "release_active", remoteRequests: ["pending", "assigned"], remoteAttempts: ["assigned", "preparing", "running"], testRuns: ["queued", "running"] } },
    { kind: "grant_admin", payload: { accountId: ownerId } },
    { kind: "create_operator_principal", payload: { principalId: "operator" } },
    { kind: "convert_owners", payload: { owners: [{ id: ownerId, status: "active" }], admin: ownerId } },
  ], "candidate plan has other authority acts");
}

/** The printed lines are what the operator reads about the worker before approving the hash. */
function checkLines(lines, { registrationId, remoteId, workerId, workerName }, { remoteProjectId }, broker) {
  check(Array.isArray(lines), "candidate prints no acts");
  const issued = broker ? 1 : 0;
  for (const line of [
    `Map remote identity ${remoteId} "${REMOTE_NAME}" (active) to new project ${remoteProjectId}: a new project created for it.`,
    `  Binding: worker ${workerId} "${workerName}" (worker active, principal active), registration ${registrationId}, not revoked, not accepted.`,
    `Revoke remote_principal_project_grants: ${issued} row(s), 0 already revoked (revocation time preserved), ${issued} revoked by this plan.`,
    "Revoke remote_worker_project_grants: 1 row(s), 0 already revoked (revocation time preserved), 1 revoked by this plan.",
    `Revoke every one of the worker tokens: ${issued} active, revoked by this plan; 0 already revoked.`,
  ]) check(lines.filter(each => each === line).length === 1, "candidate does not tell the operator what happens to the worker");
}

/**
 * What the operator approves with the hash, called from `verifyPlan` of `upgrade` with the printed answer and the stored
 * payload. `seed` is what `seedWorker` returned for this installation, and its role decides which counts are expected.
 * The plan names no principal of the worker, so that one is left to the check of the stored rows.
 *
 * Returns the two new projects, `{ remoteProjectId, localProjectId }`. The broker registers the worker for the former.
 */
export function verifyWorkerPlan(plan, payload, seed) {
  const broker = isBroker(seed);
  check(plan?.review && plan.decisions && payload, "candidate plan is unreadable");
  same([payload.review, payload.decisions], [plan.review, plan.decisions], "candidate plan file holds another review");
  same(plan.decisions, { mapping: { links: [], bindings: [], isolate: { registrations: [], remoteIdentities: [] } }, authority: {}, operator: {}, accounts: {}, authentication: {}, importOrigins: {} },
    "candidate plan holds a decision nobody made");
  const { review } = plan, { ownerId } = seed;
  same(Object.keys(review).sort(), DOMAINS, "candidate reviews other domains");
  checkAuthority(review.authority, seed, broker);
  same(review.accounts, { conversion: "convert", owners: [{ id: ownerId, status: "active" }], admin: { decision: "grant", accountId: ownerId }, ownerSessions: { active: 1, revoked: 0 } },
    "candidate converts other accounts");
  same([review.operator, review.importOrigins], [{ principal: "create" }, { repair: "absent" }], "candidate reviews another operator or a repair");
  same(review.authentication, { policy: "keep", mode: "token", tokenStored: true }, "candidate reviews another authentication policy");

  const mapped = checkMapping(review.mapping, seed), { remoteProjectId, localProjectId } = mapped;
  checkActs(payload.acts, seed, mapped);
  checkLines(plan.acts, seed, mapped, broker);
  return { remoteProjectId, localProjectId };
}
