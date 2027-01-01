// The stored rows of a provisioned worker on both of its installations, as 0.2.0 wrote them and as the candidate keeps
// them after the upgrade, and on the broker also after the worker was registered again. Every row is tied to an identity
// of the seed, so a right number of wrong rows does not pass. The databases are only read, on private copies of
// stopped instances. Every failure is fixed text and never repeats a row, an identifier or a credential.
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";
import { CANDIDATE_SCHEMA, FENCED_SCHEMA } from "./package-cutover-manifest.mjs";
import { checkSeededPolicy } from "./package-cutover-modes.mjs";

/** More rows than the seed has in any table read here, so a surplus shows as a difference. */
const ROWS = 20;
/** What the provision file of the seed says besides its identifiers, as the release stores it. */
const REMOTE_NAME = "Cutover remote", SOURCE_REMOTE = "origin", PRESETS = Object.freeze(["node:test"]), PERMISSIONS = Object.freeze(["submit", "read"]);
/** The principals every installation has. The second one comes with the upgrade. */
const INSTALLATION = "installation", OPERATOR = "operator";
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", ID = new RegExp(`^${UUID}$`), IDENTITY = new RegExp(`^wts_(${UUID})_[0-9a-f]{64}$`);
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, HASH = /^[0-9a-f]{64}$/;

const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
const text = value => typeof value === "string" && value !== "";
const instant = value => typeof value === "string" && INSTANT.test(value);
const sha256 = value => createHash("sha256").update(value).digest("hex");
/** The rows of a table with an `id`, in one order, so only what they hold is compared. */
const byId = rows => [...rows].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
const all = (db, sql) => db.prepare(`${sql} LIMIT ${ROWS}`).all().map(row => ({ ...row }));

/** Runs inside `ctx.read`, on 49 and on the candidate's schema, and returns the rows that both have. */
const sharedRecords = db => ({
  schema: db.prepare("SELECT max(version) FROM schema_migrations").pluck().get(),
  principals: all(db, "SELECT id, kind, status FROM remote_principals"),
  credentials: all(db, "SELECT * FROM principal_credentials"),
  workers: all(db, "SELECT * FROM remote_workers"),
  identities: all(db, "SELECT * FROM remote_project_identities"),
  workerGrants: all(db, "SELECT * FROM remote_worker_project_grants"),
  callerGrants: all(db, "SELECT * FROM remote_principal_project_grants"),
  registrations: all(db, "SELECT id, name, repository_path, port, launch_preset FROM projects"),
  projects: all(db, "SELECT id, name, status FROM knowledge_projects"),
  requests: db.prepare("SELECT count(*) FROM remote_verification_requests").pluck().get(),
  attempts: db.prepare("SELECT count(*) FROM remote_verification_attempts").pluck().get(),
  policy: all(db, "SELECT value_json, updated_at FROM controller_settings WHERE key = 'authentication'"),
});
/** Runs inside `ctx.read` after the upgrade and adds what only the candidate's schema has. */
const migratedRecords = db => ({
  ...sharedRecords(db),
  marker: all(db, "SELECT state, changed_at, plan_hash FROM upgrade_marker"),
  mapped: all(db, "SELECT id, parent_project_id, incarnation, mapping_version FROM projects"),
  journal: all(db, "SELECT subject_kind, subject_id, subject_incarnation, project_id, basis, plan_hash, recorded_at FROM project_mapping_journal ORDER BY subject_kind, subject_id"),
  workerProjects: all(db, "SELECT * FROM remote_worker_projects"),
  accountGrants: all(db, "SELECT account_id, role, scope_kind, project_id, granted_at FROM account_grants"),
  registered: all(db, "SELECT actor, details_json, created_at FROM controller_audit_events WHERE event_type = 'remote.worker_registered'"),
});

/** Whether the seed is the importing installation, which has neither the worker token nor its identifier. */
function importedRole(seed) {
  check(seed !== null && typeof seed === "object"
    && ["workerId", "workerName", "workerPrincipalId", "remoteId", "registrationId", "ownerId", "installationToken"].every(name => text(seed[name])), "worker seed is incomplete");
  check(new Set([seed.workerPrincipalId, seed.registrationId, seed.ownerId, seed.remoteId]).size === 4, "worker seed repeats an identifier");
  check(IDENTITY.test(seed.ownerToken), "worker seed has no usable owner session");
  if (seed.workerToken === null && seed.credentialId === null) return true;
  check(typeof seed.workerToken === "string" && text(seed.credentialId) && IDENTITY.exec(seed.workerToken)?.[1] === seed.credentialId, "worker seed has no usable worker token");
  return false;
}

/** One active credential of the release, by its identifier, its holder and the digest of the very token the seed holds. */
function checkCredential(credentials, token, { kind, principalId }, name) {
  const id = IDENTITY.exec(token)[1], row = credentials.find(each => each.id === id);
  check(row?.kind === kind && row.principal_id === principalId && row.token_prefix === `wts_${id}` && row.verifier_hash === sha256(token), `seeded ${name} is not stored for its holder`);
  check(row.status === "active" && row.revoked_at === null && instant(row.created_at), `seeded ${name} is not active`);
  return row;
}

/** What 0.2.0 stored in the role of `seed`, and nothing else in the same tables. */
function checkReleased(records, seed) {
  const imported = importedRole(seed), { workerId, workerName, workerPrincipalId, remoteId, registrationId, ownerId } = seed;
  check(records?.schema === FENCED_SCHEMA, "seeded worker installation has another schema");
  same(byId(records.principals), byId([
    { id: INSTALLATION, kind: "installation", status: "active" }, { id: ownerId, kind: "owner", status: "active" }, { id: workerPrincipalId, kind: "worker", status: "active" },
  ]), "seeded worker installation has other principals");

  checkCredential(records.credentials, seed.ownerToken, { kind: "owner_session", principalId: ownerId }, "owner session");
  if (imported) check(records.credentials.every(row => row.kind !== "worker_token" && row.principal_id !== workerPrincipalId), "importing installation stores a worker credential");
  else {
    const row = checkCredential(records.credentials, seed.workerToken, { kind: "worker_token", principalId: workerPrincipalId }, "worker token");
    check(row.label === `remote-verification:${workerId}` && row.expires_at === null && row.last_used_at === null, "seeded worker token was issued or used differently");
  }
  check(records.credentials.length === (imported ? 1 : 2), "seeded worker installation has other credentials");

  same(records.workers, [{ id: workerId, principal_id: workerPrincipalId, name: workerName, status: "active", last_contact_at: null }], "seeded worker is stored differently");
  same(records.identities, [{ id: remoteId, name: REMOTE_NAME, source_remote: SOURCE_REMOTE, status: "active" }], "seeded remote project is stored differently");
  same(records.workerGrants, [{ worker_id: workerId, project_id: remoteId, local_project_id: registrationId, preset_ids_json: JSON.stringify(PRESETS), revoked_at: null }],
    "seeded worker grant is stored differently");
  // The broker's owner may submit. The importing installation names no caller.
  same(records.callerGrants, imported ? [] : [{ principal_id: ownerId, project_id: remoteId, permissions_json: JSON.stringify(PERMISSIONS), revoked_at: null }], "seeded caller grants are stored differently");
  const [registration] = records.registrations;
  check(records.registrations.length === 1 && registration.id === registrationId && registration.launch_preset === "none", "seeded worker installation has another registration");
  check(records.requests === 0 && records.attempts === 0, "seeded worker installation has remote work");
  checkSeededPolicy(records.policy, { mode: "token", stored: true }, seed.installationToken);
}

/** The run's own instant and plan, which every row it wrote repeats. */
function checkMarker({ marker }, { credentials }) {
  const [run] = marker;
  check(marker.length === 1 && run.state === "complete" && instant(run.changed_at) && HASH.test(run.plan_hash), "upgraded worker installation does not record its run");
  check(credentials.every(row => run.changed_at >= row.created_at), "upgrade is recorded before the seeded credentials");
  return { at: run.changed_at, plan: run.plan_hash };
}

/** Each of the two subjects has its own new project under its own name, and the journal names the same one. */
function checkMapping(before, after, { remoteId, registrationId }, { remoteProjectId, localProjectId }, { at, plan }) {
  same(byId(after.registrations), byId(before.registrations), "upgrade changed the local registration");
  const [local] = after.mapped, [identity] = after.identities;
  const stamped = row => Number.isSafeInteger(row.incarnation) && row.incarnation > 0 && Number.isSafeInteger(row.mapping_version) && row.mapping_version >= row.incarnation;
  check(after.mapped.length === 1 && local.id === registrationId && local.parent_project_id === localProjectId && stamped(local), "local registration has another project");
  check(after.identities.length === 1 && identity.id === remoteId && identity.parent_project_id === remoteProjectId && stamped(identity), "remote project has another project");
  // Each new project copies the name its subject had in the release.
  const [{ name: localName }] = before.registrations, [{ name: remoteName }] = before.identities;
  same(byId(after.projects), byId([...before.projects, { id: remoteProjectId, name: remoteName, status: "active" }, { id: localProjectId, name: localName, status: "active" }]),
    "upgrade created other projects");
  same(after.identities, before.identities.map(row => ({ ...row, parent_project_id: remoteProjectId, incarnation: identity.incarnation, mapping_version: identity.mapping_version })),
    "upgrade changed the remote project");
  const entry = (kind, row, projectId) => ({ subject_kind: kind, subject_id: row.id, subject_incarnation: row.incarnation, project_id: projectId, basis: "created_project", plan_hash: plan, recorded_at: at });
  same(after.journal, [entry("registration", local, localProjectId), entry("remote_identity", identity, remoteProjectId)], "upgrade journal records another mapping");
}

/** Everything the release granted is the same row, revoked at the run's instant, and nothing revives it later. */
function checkRevoked(before, after, at) {
  const revoked = rows => rows.map(row => ({ ...row, revoked_at: at }));
  same(byId(after.credentials), byId(before.credentials.map(row => ({ ...row, status: "revoked", revoked_at: at }))), "former credentials are not revoked as they were");
  same(after.workerGrants, revoked(before.workerGrants), "former worker grant is not revoked as it was");
  same(after.callerGrants, revoked(before.callerGrants), "former caller grants are not revoked as they were");
}

/** The worker without a registration keeps its principal at generation 0. */
function checkUnregistered(before, after) {
  same(after.workers, before.workers.map(row => ({ ...row, account_id: null, generation: 0, registered_at: null, registered_by: null })), "upgrade changed the worker differently");
  check(after.workerProjects.length === 0, "unregistered worker has a project");
  check(after.registered.length === 0, "unregistered worker has a registration event");
}

/** The one registration on the broker is the first generation, made by the installation for the mapped project alone. */
function checkRegistered(after, { workerId, workerName }, { remoteProjectId }, at) {
  const [worker] = after.workers;
  check(after.workers.length === 1 && instant(worker.registered_at) && worker.registered_at >= at, "registered worker has no registration after the upgrade");
  same(worker, { id: workerId, principal_id: null, name: workerName, status: "active", last_contact_at: null, account_id: null, generation: 1,
    registered_at: worker.registered_at, registered_by: INSTALLATION }, "registered worker is stored differently");
  same(after.workerProjects, [{ worker_id: workerId, project_id: remoteProjectId, preset_ids_json: JSON.stringify(PRESETS) }], "registered worker has other projects or presets");
  // A replay writes no second event, and a refused attempt writes none.
  const [event] = after.registered;
  check(after.registered.length === 1 && event.actor === INSTALLATION && instant(event.created_at) && event.created_at >= worker.registered_at, "registered worker has no single registration event");
  same(parse(event.details_json, "registration event is unreadable"), { workerId, name: workerName, accountId: null, generation: 1, projectId: remoteProjectId, presetIds: [...PRESETS], closedAttempts: 0 },
    "registration event records another registration");
}

/** The two projects must be new and distinct, so neither can stand for an identifier that existed before. */
function checkRequest(snapshot, seed, mapping, registered) {
  const ids = [mapping?.remoteProjectId, mapping?.localProjectId];
  check(ids.every(id => typeof id === "string" && ID.test(id)) && ids[0] !== ids[1], "worker mapping does not name two projects");
  const known = new Set([seed.remoteId, seed.registrationId, seed.ownerId, seed.workerPrincipalId, seed.credentialId, ...snapshot.projects.map(row => row.id)]);
  check(ids.every(id => !known.has(id)), "worker mapping names an identifier of the release");
  check(typeof registered === "boolean", "worker registration state is not stated");
  check(!registered || !importedRole(seed), "importing installation registers no worker");
}

/** Takes the rows of the stopped 0.2.0 `instance` after they passed as those of `seed`. Only `verifyWorkerState` reads them. */
export async function snapshotWorker(ctx, instance, seed) {
  importedRole(seed);
  const records = await ctx.read(instance, sharedRecords);
  checkReleased(records, seed);
  return records;
}

/**
 * Checks the stopped `instance` on the candidate's schema against its `snapshot` after the upgrade, and with
 * `registered` after the broker's one registration too. What the release granted stays revoked in both. `mapping` names the
 * two projects the applied plan created. Returns nothing.
 */
export async function verifyWorkerState(ctx, instance, seed, snapshot, mapping, registered) {
  // Also refuses the snapshot of the other installation.
  checkReleased(snapshot, seed);
  checkRequest(snapshot, seed, mapping, registered);
  const after = await ctx.read(instance, migratedRecords);
  check(after.schema === CANDIDATE_SCHEMA, "upgraded worker installation has another schema");
  const run = checkMarker(after, snapshot);
  // The former owner is a human account now, and the worker's principal stays although no credential is left for it.
  same(byId(after.principals), byId([...snapshot.principals.map(row => row.id === seed.ownerId ? { ...row, kind: "human" } : row), { id: OPERATOR, kind: "operator", status: "active" }]),
    "upgrade changed the principals differently");
  same(after.accountGrants, [{ account_id: seed.ownerId, role: "admin", scope_kind: "installation", project_id: null, granted_at: run.at }], "upgraded worker installation grants other access");
  checkRevoked(snapshot, after, run.at);
  checkMapping(snapshot, after, seed, mapping, run);
  check(after.requests === 0 && after.attempts === 0, "upgraded worker installation has remote work");
  same(after.policy, snapshot.policy, "authentication policy was changed");
  if (registered) checkRegistered(after, seed, mapping, run.at);
  else checkUnregistered(snapshot, after);
}
