import { test } from "node:test";
import assert from "node:assert/strict";
import { safeFailure } from "./package-archive-baselines.mjs";
import { verifyWorkerPlan } from "./package-cutover-worker-plan.mjs";

/** A failure with exactly this text, which the entry would also report as it is. */
const refused = problem => {
  const message = `archive: ${problem}`;
  assert.equal(safeFailure(new Error(message)), message);
  return { message };
};

const uuid = digit => `00000000-0000-4000-8000-${String(digit).padStart(12, "0")}`;
const REGISTRATION = uuid(1), OWNER = uuid(2), PRINCIPAL = uuid(3), LOCAL = uuid(11), REMOTE = uuid(12);
const BROKER = Object.freeze({
  workerId: "cutover-worker", workerName: "Cutover worker", workerPrincipalId: PRINCIPAL, remoteId: "cutover-remote", registrationId: REGISTRATION, ownerId: OWNER,
  ownerToken: "fake-owner", installationToken: "fake-installation", workerToken: "fake-worker", credentialId: uuid(4), provisionFile: "/private/provision.json",
});
const IMPORTED = Object.freeze({ ...BROKER, workerToken: null, credentialId: null });
const ROLES = [BROKER, IMPORTED];

/** The candidate's answer and stored payload for one role, as JSON brings them, after `change` of the review both hold. */
function planOf(seed, change = () => {}, { local = LOCAL, remote = REMOTE } = {}) {
  const issued = seed === BROKER ? 1 : 0, none = { active: 0, revoked: 0, missing: 0 };
  const grant = (table, rows, revisionAdvances) => ({ table, rows, alreadyRevoked: 0, revokes: rows, revisionAdvances });
  const credential = (kind, active) => ({ kind, active, revoked: 0, revokedWithoutTime: 0, revokes: active });
  const created = projectId => ({ projectId, basis: "created_project", created: true, existing: false });
  const review = {
    mapping: {
      registrations: [{ id: REGISTRATION, name: "synthetic-worker", incarnation: 0, outcome: created(local), link: null, nomination: null,
        inventory: { vaultRecords: 0, reservations: 0, activeReservations: 0, testRuns: 0, environmentProfiles: 0 } }],
      remoteIdentities: [{ id: "cutover-remote", name: "Cutover remote", status: "active", incarnation: 0, outcome: created(remote),
        bindings: [{ workerId: "cutover-worker", workerName: "Cutover worker", workerStatus: "active", workerPrincipalStatus: "active", registrationId: REGISTRATION, revoked: false, accepted: false }],
        nomination: null, inventory: { requests: 0, attempts: 0 } }],
      projects: [],
      newProjects: [
        { id: local, name: "synthetic-worker", naming: "copied", sourceLength: 16, createdFor: { kind: "registration", id: REGISTRATION }, registrations: [REGISTRATION], remoteIdentities: [] },
        { id: remote, name: "Cutover remote", naming: "copied", sourceLength: 14, createdFor: { kind: "remote_identity", id: "cutover-remote" }, registrations: [], remoteIdentities: ["cutover-remote"] },
      ].sort((a, b) => a.id < b.id ? -1 : 1),
      untouchedProjects: 0,
    },
    authority: {
      grantTables: [grant("knowledge_project_grants", 0, false), grant("knowledge_role_bindings", 0, true), grant("runtime_delegations", 0, true), grant("runtime_human_memberships", 0, true),
        grant("remote_principal_project_grants", issued, false), grant("remote_worker_project_grants", 1, false)],
      credentialScopes: { rows: 0, inert: 0, credentials: { before: none, after: { ...none } } },
      credentials: [credential("agent_token", 0), credential("owner_session", 1), credential("worker_token", issued)],
      reservations: { active: 0, released: 0, releases: 0 },
      claimSlots: { active: 0, empty: 0, releases: 0 },
      remoteRequests: { phases: { pending: 0, assigned: 0, completed: 0, cancelled: 0 }, cancels: 0 },
      remoteAttempts: { phases: { assigned: 0, preparing: 0, running: 0, succeeded: 0, failed: 0, cancel_requested: 0, cancelled: 0, uncertain: 0 }, cancels: 0 },
      testRuns: { queued: 0, running: 0, unfinishedSummaries: 0, interrupts: 0, trimmed: 0 },
      owners: [{ id: OWNER, status: "active" }],
      admin: { decision: "grant", accountId: OWNER },
    },
    operator: { principal: "create" },
    accounts: { conversion: "convert", owners: [{ id: OWNER, status: "active" }], admin: { decision: "grant", accountId: OWNER }, ownerSessions: { active: 1, revoked: 0 } },
    authentication: { policy: "keep", mode: "token", tokenStored: true },
    importOrigins: { repair: "absent" },
  };
  const decisions = { mapping: { links: [], bindings: [], isolate: { registrations: [], remoteIdentities: [] } }, authority: {}, operator: {}, accounts: {}, authentication: {}, importOrigins: {} };
  const payload = { review, decisions, acts: [
    { kind: "create_project", payload: { projectId: local, name: "synthetic-worker" } },
    { kind: "create_project", payload: { projectId: remote, name: "Cutover remote" } },
    { kind: "attach_registration", payload: { registrationId: REGISTRATION, projectId: local, basis: "created_project" } },
    { kind: "map_remote_identity", payload: { remoteIdentityId: "cutover-remote", projectId: remote, basis: "created_project" } },
    { kind: "revoke_old_grants", payload: { tables: ["knowledge_project_grants", "knowledge_role_bindings", "runtime_delegations", "runtime_human_memberships", "remote_principal_project_grants", "remote_worker_project_grants"] } },
    { kind: "revoke_credentials", payload: { kinds: ["agent_token", "owner_session", "worker_token"] } },
    { kind: "release_running_work", payload: { reservations: "release_active", remoteRequests: ["pending", "assigned"], remoteAttempts: ["assigned", "preparing", "running"], testRuns: ["queued", "running"] } },
    { kind: "grant_admin", payload: { accountId: OWNER } },
    { kind: "create_operator_principal", payload: { principalId: "operator" } },
    { kind: "convert_owners", payload: { owners: [{ id: OWNER, status: "active" }], admin: OWNER } },
  ] };
  const plan = { review, decisions, acts: [
    "Another line.",
    `Map remote identity cutover-remote "Cutover remote" (active) to new project ${remote}: a new project created for it.`,
    `  Binding: worker cutover-worker "Cutover worker" (worker active, principal active), registration ${REGISTRATION}, not revoked, not accepted.`,
    `Revoke remote_principal_project_grants: ${issued} row(s), 0 already revoked (revocation time preserved), ${issued} revoked by this plan.`,
    "Revoke remote_worker_project_grants: 1 row(s), 0 already revoked (revocation time preserved), 1 revoked by this plan.",
    `Revoke every one of the worker tokens: ${issued} active, revoked by this plan; 0 already revoked.`,
  ] };
  change(review, decisions);
  return JSON.parse(JSON.stringify([plan, payload]));
}
/** The verification of a plan whose printed answer or stored payload alone is changed afterwards. */
const edited = (seed, change) => () => {
  const [plan, payload] = planOf(seed);
  change(plan, payload);
  return verifyWorkerPlan(plan, payload, seed);
};

test("the plan of either role gives the remote project and the registration a project each", () => {
  for (const seed of ROLES) {
    assert.deepEqual(verifyWorkerPlan(...planOf(seed), seed), { remoteProjectId: REMOTE, localProjectId: LOCAL });
    // The identifiers are random, so the review may list the two projects the other way round.
    const swapped = { local: REMOTE, remote: LOCAL };
    assert.deepEqual(verifyWorkerPlan(...planOf(seed, undefined, swapped), seed), { remoteProjectId: LOCAL, localProjectId: REMOTE });
  }
});

test("the plan of one role is refused for the other", () => {
  assert.throws(() => verifyWorkerPlan(...planOf(BROKER), IMPORTED), refused("candidate reviews other old grants"));
  assert.throws(() => verifyWorkerPlan(...planOf(IMPORTED), BROKER), refused("candidate reviews other old grants"));
  const caller = ({ authority }) => { Object.assign(authority.grantTables[4], { rows: 1, revokes: 1 }); };
  assert.throws(() => verifyWorkerPlan(...planOf(IMPORTED, caller), BROKER), refused("candidate reviews other credentials"));
});

test("the plan must name the subjects of its seed", () => {
  for (const [change, problem] of [
    [{ registrationId: uuid(9) }, "candidate reviews other registrations"],
    [{ remoteId: "another-remote" }, "candidate reviews other remote identities"],
    [{ workerId: "another-worker" }, "candidate reviews another worker binding"],
    [{ workerName: "Another worker" }, "candidate reviews another worker binding"],
    [{ ownerId: uuid(9) }, "candidate reviews another owner"],
  ]) for (const seed of ROLES) assert.throws(() => verifyWorkerPlan(...planOf(seed), { ...seed, ...change }), refused(problem));
});

test("a seed without its identifiers or with half a role is refused", () => {
  for (const change of [{ registrationId: null }, { remoteId: "" }, { workerId: undefined }, { workerPrincipalId: null }, { workerPrincipalId: OWNER }, { ownerId: 1 }, { workerName: null }, { workerName: "x".repeat(1_025) }]) {
    assert.throws(() => verifyWorkerPlan(...planOf(BROKER), { ...BROKER, ...change }), refused("worker seed is incomplete"));
  }
  assert.throws(() => verifyWorkerPlan(...planOf(BROKER), null), refused("worker seed is incomplete"));
  for (const change of [{ workerToken: null }, { credentialId: null }, { credentialId: "" }, { workerToken: undefined, credentialId: undefined }]) {
    assert.throws(() => verifyWorkerPlan(...planOf(BROKER), { ...BROKER, ...change }), refused("worker seed has no single role"));
  }
});

test("another review is refused on both sides, also when the plan file agrees with it", () => {
  const grants = "candidate reviews other old grants", credentials = "candidate reviews other credentials", work = "candidate reviews work in flight";
  const registration = "candidate maps the registration differently", remote = "candidate maps the remote identity differently", binding = "candidate reviews another worker binding";
  const own = "candidate does not give each subject a project of its own", projects = "candidate creates other projects";
  for (const [problem, change] of [
    ["candidate plan holds a decision nobody made", (review, decisions) => { decisions.mapping.bindings.push({ remoteIdentityId: "cutover-remote", registrationId: REGISTRATION }); }],
    ["candidate plan holds a decision nobody made", (review, decisions) => { decisions.mapping.isolate.remoteIdentities.push("cutover-remote"); }],
    ["candidate plan holds a decision nobody made", (review, decisions) => { decisions.authentication.convertLegacyTo = "token"; }],
    ["candidate reviews other domains", review => { delete review.importOrigins; }],
    ["candidate reviews other domains", review => { review.workers = {}; }],
    [grants, ({ authority }) => { Object.assign(authority.grantTables[5], { alreadyRevoked: 1, revokes: 0 }); }],
    [grants, ({ authority }) => { Object.assign(authority.grantTables[0], { rows: 1, revokes: 1 }); }],
    [grants, ({ authority }) => { authority.grantTables.pop(); }],
    [grants, review => { review.authority = null; }],
    [credentials, ({ authority }) => { authority.credentials[1].revokes = 0; }],
    [credentials, ({ authority }) => { Object.assign(authority.credentials[2], { active: 2, revokes: 2 }); }],
    [credentials, ({ authority }) => { authority.credentials[2].revoked = 1; }],
    ["candidate reviews a credential scope", ({ authority }) => { Object.assign(authority.credentialScopes, { rows: 1, inert: 1 }); }],
    [work, ({ authority }) => { Object.assign(authority.reservations, { active: 1, releases: 1 }); }],
    [work, ({ authority }) => { delete authority.claimSlots; }],
    [work, ({ authority }) => { authority.remoteRequests.phases.completed = 1; }],
    [work, ({ authority }) => { Object.assign(authority.remoteAttempts, { cancels: 1 }); }],
    [work, ({ authority }) => { authority.testRuns.queued = 1; }],
    ["candidate reviews another owner", ({ authority }) => { authority.owners.push({ id: PRINCIPAL, status: "active" }); }],
    ["candidate reviews another owner", ({ authority }) => { authority.admin = { decision: "none", reason: "several_owners" }; }],
    ["candidate converts other accounts", ({ accounts }) => { accounts.owners[0].id = PRINCIPAL; }],
    ["candidate converts other accounts", ({ accounts }) => { accounts.ownerSessions.active = 2; }],
    ["candidate reviews another operator or a repair", ({ operator }) => { operator.principal = "present"; }],
    ["candidate reviews another operator or a repair", ({ importOrigins }) => { importOrigins.repair = "verified"; }],
    ["candidate reviews another authentication policy", ({ authentication }) => { authentication.tokenStored = false; }],
    ["candidate reviews another authentication policy", ({ authentication }) => { authentication.mode = "open"; }],
    ["candidate mapping review is unreadable", ({ mapping }) => { delete mapping.remoteIdentities; }],
    ["candidate reviews other registrations", ({ mapping }) => { mapping.registrations.push(mapping.registrations[0]); }],
    ["candidate reviews other remote identities", ({ mapping }) => { mapping.remoteIdentities.pop(); }],
    ["candidate reviews other remote identities", ({ mapping }) => { mapping.remoteIdentities.push(mapping.remoteIdentities[0]); }],
    [own, ({ mapping }) => { mapping.remoteIdentities[0].outcome = { projectId: LOCAL, basis: "accepted_binding", created: false, existing: false }; }],
    [own, ({ mapping }) => { mapping.registrations[0].outcome.projectId = REGISTRATION; }],
    [own, ({ mapping }) => { mapping.remoteIdentities[0].outcome.projectId = "cutover-project"; }],
    [own, ({ mapping }) => { delete mapping.registrations[0].outcome; }],
    ["candidate review of the registration is unreadable", ({ mapping }) => { mapping.registrations[0].name = null; }],
    ["candidate review of the registration is unreadable", ({ mapping }) => { mapping.registrations[0].inventory.environmentProfiles = null; }],
    [registration, ({ mapping }) => { mapping.registrations[0].outcome.basis = "accepted_link"; }],
    [registration, ({ mapping }) => { mapping.registrations[0].link = { projectId: uuid(9), linkedAt: null, accepted: false, lastChange: null }; }],
    [registration, ({ mapping }) => { mapping.registrations[0].inventory.testRuns = 1; }],
    [binding, ({ mapping }) => { mapping.remoteIdentities[0].bindings[0].accepted = true; }],
    [binding, ({ mapping }) => { mapping.remoteIdentities[0].bindings[0].revoked = true; }],
    [binding, ({ mapping }) => { mapping.remoteIdentities[0].bindings[0].registrationId = uuid(9); }],
    [binding, ({ mapping }) => { mapping.remoteIdentities[0].bindings[0].workerPrincipalStatus = null; }],
    [binding, ({ mapping }) => { mapping.remoteIdentities[0].bindings = []; }],
    [remote, ({ mapping }) => { mapping.remoteIdentities[0].outcome.basis = "journal_reuse"; }],
    [remote, ({ mapping }) => { mapping.remoteIdentities[0].name = "Another remote"; }],
    [remote, ({ mapping }) => { mapping.remoteIdentities[0].inventory.requests = 1; }],
    [projects, ({ mapping }) => { mapping.newProjects.pop(); }],
    [projects, ({ mapping }) => { mapping.newProjects[0].remoteIdentities.push("cutover-remote"); }],
    [projects, ({ mapping }) => { mapping.newProjects[1].createdFor.id = "another-remote"; }],
    ["candidate reviews an existing project", ({ mapping }) => { mapping.projects.push({ id: uuid(9) }); }],
    ["candidate reviews an existing project", ({ mapping }) => { mapping.untouchedProjects = 1; }],
  ]) for (const seed of ROLES) assert.throws(() => verifyWorkerPlan(...planOf(seed, change), seed), refused(problem));
});

test("a plan file with another review, decision or act is refused", () => {
  const review = "candidate plan file holds another review", mapping = "candidate plan has other mapping acts", authority = "candidate plan has other authority acts";
  for (const [problem, change] of [
    ["candidate plan is unreadable", plan => { delete plan.review; }],
    ["candidate plan is unreadable", plan => { delete plan.decisions; }],
    [review, (plan, payload) => { payload.review.mapping.remoteIdentities[0].bindings[0].accepted = true; }],
    [review, (plan, payload) => { delete payload.decisions; }],
    ["candidate plan has no acts", (plan, payload) => { delete payload.acts; }],
    [mapping, (plan, payload) => { payload.acts[0].payload.projectId = uuid(9); }],
    [mapping, (plan, payload) => { payload.acts[1].payload.name = "Another remote"; }],
    [mapping, (plan, payload) => { payload.acts[2].payload.projectId = REMOTE; }],
    [mapping, (plan, payload) => { Object.assign(payload.acts[3].payload, { projectId: LOCAL, basis: "accepted_binding" }); }],
    [mapping, (plan, payload) => { payload.acts.splice(3, 1); }],
    [authority, (plan, payload) => { payload.acts[4].payload.tables.pop(); }],
    [authority, (plan, payload) => { payload.acts[5].payload.kinds.pop(); }],
    [authority, (plan, payload) => { payload.acts.splice(6, 1); }],
    [authority, (plan, payload) => { payload.acts[7].payload.accountId = PRINCIPAL; }],
    [authority, (plan, payload) => { payload.acts.pop(); }],
    [authority, (plan, payload) => { payload.acts.push({ kind: "convert_legacy_authentication", payload: {} }); }],
  ]) for (const seed of ROLES) assert.throws(edited(seed, change), refused(problem));
  for (const seed of ROLES) assert.throws(() => verifyWorkerPlan(planOf(seed)[0], null, seed), refused("candidate plan is unreadable"));
});

test("the operator reads once what happens to the worker, its grants and its token", () => {
  const untold = refused("candidate does not tell the operator what happens to the worker");
  for (const seed of ROLES) {
    for (const line of [1, 2, 3, 4, 5]) {
      assert.throws(edited(seed, plan => { plan.acts.splice(line, 1); }), untold);
      assert.throws(edited(seed, plan => { plan.acts.push(plan.acts[line]); }), untold);
    }
    assert.throws(edited(seed, plan => { plan.acts[2] = plan.acts[2].replace("not accepted", "accepted"); }), untold);
    assert.throws(edited(seed, plan => { delete plan.acts; }), refused("candidate prints no acts"));
  }
});
