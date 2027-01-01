import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createRequire } from "node:module";
import { safeFailure } from "./package-archive-baselines.mjs";
import { snapshotWorker, verifyWorkerState } from "./package-cutover-worker-state.mjs";

// The checkout's own driver, as in the runtime's test. The queries under test run on a real database in memory.
const Database = createRequire(import.meta.url)("better-sqlite3");

/** A failure with exactly this text, which the entry would also report as it is. */
const refused = problem => {
  const message = `archive: ${problem}`;
  assert.equal(safeFailure(new Error(message)), message);
  return { message };
};
const sha256 = value => createHash("sha256").update(value).digest("hex");
const uuid = digit => `00000000-0000-4000-8000-${String(digit).padStart(12, "0")}`;
const token = (prefix, digit) => `${prefix}_${uuid(digit)}_${"a".repeat(64)}`;
const START = Date.parse("2027-01-01T10:00:00.000Z"), at = seconds => new Date(START + seconds * 1_000).toISOString();
const APPLIED = at(100), REGISTERED = at(200), PLAN = "d".repeat(64);
/** The two projects that the upgrade creates. */
const MAPPING = { remoteProjectId: uuid(31), localProjectId: uuid(32) };
const INSTANCE = { name: "synthetic" };

const BROKER = {
  workerId: "cutover-worker", workerName: "Cutover worker", workerPrincipalId: uuid(1), remoteId: "cutover-remote", registrationId: uuid(2), ownerId: uuid(3),
  ownerToken: token("wts", 11), installationToken: token("wsi", 12), workerToken: token("wts", 13), credentialId: uuid(13), provisionFile: "/private/provision.json",
};
/** The other installation has the broker's worker principal, and its own owner, registration and token. */
const IMPORTED = { ...BROKER, registrationId: uuid(4), ownerId: uuid(5), ownerToken: token("wts", 14), installationToken: token("wsi", 15), workerToken: null, credentialId: null };
const ROLES = [BROKER, IMPORTED];

const ctxOf = db => ({
  async read(instance, query) { assert.equal(instance, INSTANCE); return query(db); },
});
const insert = (db, table, row) => db.prepare(`INSERT INTO ${table}(${Object.keys(row).join(", ")}) VALUES(${Object.keys(row).map(() => "?").join(", ")})`).run(...Object.values(row));

/** The columns of 0.2.0 that are read here, filled as its provisioning leaves them in the role of `seed`. */
function releasedDatabase(seed) {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE schema_migrations(version INTEGER PRIMARY KEY, applied_at TEXT NOT NULL);
    CREATE TABLE remote_principals(id TEXT PRIMARY KEY, kind TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE principal_credentials(id TEXT PRIMARY KEY, principal_id TEXT NOT NULL, kind TEXT NOT NULL, label TEXT NOT NULL, token_prefix TEXT NOT NULL, verifier_hash TEXT NOT NULL,
      status TEXT NOT NULL, expires_at TEXT, created_at TEXT NOT NULL, revoked_at TEXT, last_used_at TEXT);
    CREATE TABLE remote_workers(id TEXT PRIMARY KEY, principal_id TEXT UNIQUE, name TEXT NOT NULL, status TEXT NOT NULL, last_contact_at TEXT);
    CREATE TABLE remote_project_identities(id TEXT PRIMARY KEY, name TEXT NOT NULL, source_remote TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE remote_worker_project_grants(worker_id TEXT NOT NULL, project_id TEXT NOT NULL, local_project_id TEXT NOT NULL, preset_ids_json TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY(worker_id, project_id));
    CREATE TABLE remote_principal_project_grants(principal_id TEXT NOT NULL, project_id TEXT NOT NULL, permissions_json TEXT NOT NULL, revoked_at TEXT, PRIMARY KEY(principal_id, project_id));
    CREATE TABLE projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, repository_path TEXT NOT NULL, port INTEGER NOT NULL, launch_preset TEXT NOT NULL);
    CREATE TABLE knowledge_projects(id TEXT PRIMARY KEY, name TEXT NOT NULL, status TEXT NOT NULL);
    CREATE TABLE remote_verification_requests(id TEXT PRIMARY KEY);
    CREATE TABLE remote_verification_attempts(id TEXT PRIMARY KEY);
    CREATE TABLE controller_settings(key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at TEXT NOT NULL);
    CREATE TABLE controller_audit_events(id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT NOT NULL, actor TEXT NOT NULL, details_json TEXT NOT NULL, created_at TEXT NOT NULL);
    INSERT INTO schema_migrations VALUES(1, '${at(0)}'),(49, '${at(0)}');
    INSERT INTO controller_settings VALUES('server_capacity', '{}', '${at(0)}');
    INSERT INTO controller_audit_events(event_type, actor, details_json, created_at) VALUES('remote.worker_saved', 'synthetic', '{}', '${at(3)}');`);
  const { workerId, workerName, workerPrincipalId, remoteId, registrationId, ownerId } = seed;
  for (const [id, kind] of [["installation", "installation"], [ownerId, "owner"], [workerPrincipalId, "worker"]]) insert(db, "remote_principals", { id, kind, status: "active" });
  const credential = (secret, principalId, kind, label, usedAt) => insert(db, "principal_credentials", { id: secret.slice(4, 40), principal_id: principalId, kind, label, token_prefix: secret.slice(0, 40),
    verifier_hash: sha256(secret), status: "active", expires_at: null, created_at: at(1), revoked_at: null, last_used_at: usedAt });
  credential(seed.ownerToken, ownerId, "owner_session", "Local owner bootstrap", at(3));
  if (seed.workerToken !== null) credential(seed.workerToken, workerPrincipalId, "worker_token", `remote-verification:${workerId}`, null);
  insert(db, "remote_workers", { id: workerId, principal_id: workerPrincipalId, name: workerName, status: "active", last_contact_at: null });
  insert(db, "remote_project_identities", { id: remoteId, name: "Cutover remote", source_remote: "origin", status: "active" });
  insert(db, "remote_worker_project_grants", { worker_id: workerId, project_id: remoteId, local_project_id: registrationId, preset_ids_json: '["node:test"]', revoked_at: null });
  if (seed.workerToken !== null) insert(db, "remote_principal_project_grants", { principal_id: ownerId, project_id: remoteId, permissions_json: '["submit","read"]', revoked_at: null });
  insert(db, "projects", { id: registrationId, name: "synthetic-worker", repository_path: "/private/repository", port: 21_874, launch_preset: "none" });
  const installationId = seed.installationToken.slice(4, 40);
  insert(db, "controller_settings", { key: "authentication", value_json: JSON.stringify({ mode: "token",
    token: { id: installationId, prefix: `wsi_${installationId}`, verifierHash: sha256(seed.installationToken), createdAt: at(2) }, generation: 1 }), updated_at: at(2) });
  return db;
}
/** What the upgrade does to these rows, and what it records. */
function upgradeDatabase(db, { ownerId, remoteId, registrationId }) {
  db.exec(`INSERT INTO schema_migrations VALUES(64, '${at(99)}');
    CREATE TABLE upgrade_marker(singleton INTEGER PRIMARY KEY, state TEXT NOT NULL, changed_at TEXT NOT NULL, plan_hash TEXT);
    INSERT INTO upgrade_marker VALUES(1, 'complete', '${APPLIED}', '${PLAN}');
    UPDATE remote_principals SET kind = 'human' WHERE kind = 'owner';
    INSERT INTO remote_principals VALUES('operator', 'operator', 'active');
    UPDATE principal_credentials SET status = 'revoked', revoked_at = coalesce(revoked_at, '${APPLIED}');
    UPDATE remote_worker_project_grants SET revoked_at = '${APPLIED}';
    UPDATE remote_principal_project_grants SET revoked_at = '${APPLIED}';
    ALTER TABLE remote_workers ADD COLUMN account_id TEXT;
    ALTER TABLE remote_workers ADD COLUMN generation INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE remote_workers ADD COLUMN registered_at TEXT;
    ALTER TABLE remote_workers ADD COLUMN registered_by TEXT;
    CREATE TABLE remote_worker_projects(worker_id TEXT NOT NULL, project_id TEXT NOT NULL, preset_ids_json TEXT NOT NULL, PRIMARY KEY(worker_id, project_id)) WITHOUT ROWID;
    CREATE TABLE account_grants(account_id TEXT NOT NULL, role TEXT NOT NULL, scope_kind TEXT NOT NULL, project_id TEXT, granted_at TEXT NOT NULL);
    CREATE TABLE project_mapping_journal(sequence INTEGER PRIMARY KEY AUTOINCREMENT, subject_kind TEXT NOT NULL, subject_id TEXT NOT NULL, subject_incarnation INTEGER NOT NULL, project_id TEXT NOT NULL,
      basis TEXT NOT NULL, plan_hash TEXT NOT NULL, run_receipt TEXT NOT NULL, recorded_at TEXT NOT NULL);`);
  for (const table of ["projects", "remote_project_identities"]) db.exec(`ALTER TABLE ${table} ADD COLUMN parent_project_id TEXT;
    ALTER TABLE ${table} ADD COLUMN incarnation INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE ${table} ADD COLUMN mapping_version INTEGER NOT NULL DEFAULT 0;`);
  insert(db, "account_grants", { account_id: ownerId, role: "admin", scope_kind: "installation", project_id: null, granted_at: APPLIED });
  for (const [index, [table, kind, id, projectId]] of [["projects", "registration", registrationId, MAPPING.localProjectId], ["remote_project_identities", "remote_identity", remoteId, MAPPING.remoteProjectId]].entries()) {
    insert(db, "knowledge_projects", { id: projectId, name: db.prepare(`SELECT name FROM ${table} WHERE id = ?`).pluck().get(id), status: "active" });
    db.prepare(`UPDATE ${table} SET parent_project_id = ?, incarnation = ?, mapping_version = ? WHERE id = ?`).run(projectId, index + 1, index + 1, id);
    insert(db, "project_mapping_journal", { subject_kind: kind, subject_id: id, subject_incarnation: index + 1, project_id: projectId, basis: "created_project", plan_hash: PLAN, run_receipt: uuid(40), recorded_at: APPLIED });
  }
}
/** What the broker's `worker register` writes for the remote project. */
function registerWorker(db, { workerId, workerName }) {
  db.prepare("UPDATE remote_workers SET principal_id = NULL, generation = 1, registered_at = ?, registered_by = 'installation' WHERE id = ?").run(REGISTERED, workerId);
  insert(db, "remote_worker_projects", { worker_id: workerId, project_id: MAPPING.remoteProjectId, preset_ids_json: '["node:test"]' });
  insert(db, "controller_audit_events", { event_type: "remote.worker_registered", actor: "installation", created_at: at(201),
    details_json: JSON.stringify({ workerId, name: workerName, accountId: null, generation: 1, projectId: MAPPING.remoteProjectId, presetIds: ["node:test"], closedAttempts: 0 }) });
}

/** A snapshot of the release after `change`, which must alter a row. */
async function snapshotAfter(seed, change = null, named = seed) {
  const db = releasedDatabase(seed);
  try {
    if (change !== null) assert.ok(db.prepare(change).run().changes > 0);
    return await snapshotWorker(ctxOf(db), INSTANCE, named);
  } finally { db.close(); }
}
/** The check of the upgraded database after `change`, with what the case hands over replaced by `handed`. */
async function verifyAfter(seed, registered, change = null, handed = {}) {
  const db = releasedDatabase(seed);
  try {
    const snapshot = await snapshotWorker(ctxOf(db), INSTANCE, seed);
    upgradeDatabase(db, seed);
    if (registered) registerWorker(db, seed);
    if (change !== null) assert.ok(db.prepare(change).run().changes > 0);
    const given = { seed, snapshot, mapping: MAPPING, registered, ...handed };
    return await verifyWorkerState(ctxOf(db), INSTANCE, given.seed, given.snapshot, given.mapping, given.registered);
  } finally { db.close(); }
}

test("both roles pass before and after the upgrade, and the broker after its registration", async () => {
  for (const seed of ROLES) {
    const snapshot = await snapshotAfter(seed);
    assert.equal(snapshot.credentials.length, seed === BROKER ? 2 : 1);
    assert.equal(snapshot.callerGrants.length, seed === BROKER ? 1 : 0);
    assert.equal(await verifyAfter(seed, false), undefined);
  }
  assert.equal(await verifyAfter(BROKER, true), undefined);
});

test("the order of the stored rows does not matter", async () => {
  const db = releasedDatabase(BROKER);
  try {
    const snapshot = await snapshotWorker(ctxOf(db), INSTANCE, BROKER);
    upgradeDatabase(db, BROKER);
    const turned = { ...snapshot, principals: snapshot.principals.toReversed(), credentials: snapshot.credentials.toReversed() };
    await verifyWorkerState(ctxOf(db), INSTANCE, BROKER, turned, MAPPING, false);
  } finally { db.close(); }
});

test("released rows of another identity, state or role are refused", async () => {
  const other = uuid(90);
  for (const [change, problem] of [
    ["INSERT INTO schema_migrations VALUES(50, '')", "seeded worker installation has another schema"],
    [`INSERT INTO remote_principals VALUES('${other}', 'worker', 'active')`, "seeded worker installation has other principals"],
    ["UPDATE remote_principals SET status = 'revoked' WHERE kind = 'worker'", "seeded worker installation has other principals"],
    [`UPDATE principal_credentials SET verifier_hash = '${"b".repeat(64)}' WHERE kind = 'owner_session'`, "seeded owner session is not stored for its holder"],
    ["UPDATE principal_credentials SET status = 'revoked' WHERE kind = 'owner_session'", "seeded owner session is not active"],
    [`UPDATE remote_workers SET principal_id = '${other}'`, "seeded worker is stored differently"],
    ["UPDATE remote_workers SET name = 'Other'", "seeded worker is stored differently"],
    [`UPDATE remote_workers SET last_contact_at = '${at(5)}'`, "seeded worker is stored differently"],
    ["UPDATE remote_project_identities SET source_remote = 'upstream'", "seeded remote project is stored differently"],
    [`UPDATE remote_worker_project_grants SET local_project_id = '${other}'`, "seeded worker grant is stored differently"],
    ["UPDATE remote_worker_project_grants SET preset_ids_json = '[]'", "seeded worker grant is stored differently"],
    [`UPDATE remote_worker_project_grants SET revoked_at = '${at(5)}'`, "seeded worker grant is stored differently"],
    ["UPDATE projects SET launch_preset = 'node'", "seeded worker installation has another registration"],
    [`INSERT INTO projects VALUES('${other}', 'Other', '/private/other', 1, 'none')`, "seeded worker installation has another registration"],
    ["INSERT INTO remote_verification_requests VALUES('request')", "seeded worker installation has remote work"],
    ["INSERT INTO remote_verification_attempts VALUES('attempt')", "seeded worker installation has remote work"],
    ["DELETE FROM controller_settings WHERE key = 'authentication'", "released installation has no authentication policy"],
    ["UPDATE controller_settings SET value_json = '{\"mode\":\"open\",\"token\":null,\"generation\":1}' WHERE key = 'authentication'", "released installation has another authentication mode"],
  ]) for (const seed of ROLES) await assert.rejects(snapshotAfter(seed, change), refused(problem));
});

test("the worker token and the caller belong to the broker alone", async () => {
  const held = principalId => `'${uuid(91)}', '${principalId}', 'worker_token', 'synthetic', 'wts_${uuid(91)}', '${"b".repeat(64)}', 'active', NULL, '${at(1)}', NULL, NULL`;
  for (const [seed, change, problem] of [
    [BROKER, "DELETE FROM principal_credentials WHERE kind = 'worker_token'", "seeded worker token is not stored for its holder"],
    [BROKER, `UPDATE principal_credentials SET principal_id = '${BROKER.ownerId}' WHERE kind = 'worker_token'`, "seeded worker token is not stored for its holder"],
    [BROKER, "UPDATE principal_credentials SET kind = 'agent_token' WHERE kind = 'worker_token'", "seeded worker token is not stored for its holder"],
    [BROKER, `UPDATE principal_credentials SET verifier_hash = '${"b".repeat(64)}' WHERE kind = 'worker_token'`, "seeded worker token is not stored for its holder"],
    [BROKER, `UPDATE principal_credentials SET revoked_at = '${at(5)}' WHERE kind = 'worker_token'`, "seeded worker token is not active"],
    [BROKER, `UPDATE principal_credentials SET last_used_at = '${at(5)}' WHERE kind = 'worker_token'`, "seeded worker token was issued or used differently"],
    [BROKER, "UPDATE principal_credentials SET label = 'other' WHERE kind = 'worker_token'", "seeded worker token was issued or used differently"],
    [BROKER, `INSERT INTO principal_credentials VALUES(${held(BROKER.workerPrincipalId)})`, "seeded worker installation has other credentials"],
    [BROKER, "DELETE FROM remote_principal_project_grants", "seeded caller grants are stored differently"],
    [BROKER, "UPDATE remote_principal_project_grants SET permissions_json = '[\"read\"]'", "seeded caller grants are stored differently"],
    [IMPORTED, `INSERT INTO principal_credentials VALUES(${held(IMPORTED.workerPrincipalId)})`, "importing installation stores a worker credential"],
    [IMPORTED, `INSERT INTO remote_principal_project_grants VALUES('${IMPORTED.ownerId}', 'cutover-remote', '["submit","read"]', NULL)`, "seeded caller grants are stored differently"],
  ]) await assert.rejects(snapshotAfter(seed, change), refused(problem));
});

test("a seed that is incomplete, mixed or of the other installation is refused", async () => {
  for (const [change, problem] of [
    [{ workerId: "" }, "worker seed is incomplete"],
    [{ installationToken: null }, "worker seed is incomplete"],
    [{ ownerId: BROKER.workerPrincipalId }, "worker seed repeats an identifier"],
    [{ ownerToken: "private-value" }, "worker seed has no usable owner session"],
    [{ workerToken: null }, "worker seed has no usable worker token"],
    [{ credentialId: null }, "worker seed has no usable worker token"],
    [{ credentialId: uuid(92) }, "worker seed has no usable worker token"],
    [{ workerPrincipalId: uuid(92) }, "seeded worker installation has other principals"],
    [{ registrationId: uuid(92) }, "seeded worker grant is stored differently"],
  ]) await assert.rejects(snapshotAfter(BROKER, null, { ...BROKER, ...change }), refused(problem));
  await assert.rejects(snapshotAfter(BROKER, null, null), refused("worker seed is incomplete"));
  await assert.rejects(snapshotAfter(BROKER, null, IMPORTED), refused("seeded worker installation has other principals"));
  // Named as the importing installation, the broker still stores the credential.
  await assert.rejects(snapshotAfter(BROKER, null, { ...BROKER, workerToken: null, credentialId: null }), refused("importing installation stores a worker credential"));
  await assert.rejects(verifyAfter(BROKER, false, null, { snapshot: await snapshotAfter(IMPORTED) }), refused("seeded worker installation has other principals"));
  await assert.rejects(verifyAfter(BROKER, false, null, { snapshot: undefined }), refused("seeded worker installation has another schema"));
});

test("an unusable mapping or registration state is refused", async () => {
  const unnamed = "worker mapping does not name two projects", known = "worker mapping names an identifier of the release";
  for (const [handed, problem] of [
    [{ mapping: null }, unnamed],
    [{ mapping: { ...MAPPING, localProjectId: MAPPING.remoteProjectId } }, unnamed],
    [{ mapping: { ...MAPPING, remoteProjectId: BROKER.remoteId } }, unnamed],
    [{ mapping: { ...MAPPING, localProjectId: BROKER.registrationId } }, known],
    [{ mapping: { ...MAPPING, remoteProjectId: BROKER.credentialId } }, known],
    [{ registered: undefined }, "worker registration state is not stated"],
  ]) await assert.rejects(verifyAfter(BROKER, false, null, handed), refused(problem));
  await assert.rejects(verifyAfter(IMPORTED, true), refused("importing installation registers no worker"));
  // The two projects are not interchangeable.
  await assert.rejects(verifyAfter(BROKER, false, null, { mapping: { remoteProjectId: MAPPING.localProjectId, localProjectId: MAPPING.remoteProjectId } }), refused("local registration has another project"));
});

/** Every state that must hold after the upgrade, whether or not the worker is registered again. */
const KEPT = [
  ["UPDATE schema_migrations SET version = 63 WHERE version = 64", "upgraded worker installation has another schema"],
  ["DELETE FROM upgrade_marker", "upgraded worker installation does not record its run"],
  ["UPDATE upgrade_marker SET state = 'pending'", "upgraded worker installation does not record its run"],
  [`UPDATE upgrade_marker SET changed_at = '${at(0)}'`, "upgrade is recorded before the seeded credentials"],
  ["UPDATE remote_principals SET kind = 'owner' WHERE kind = 'human'", "upgrade changed the principals differently"],
  ["DELETE FROM remote_principals WHERE kind = 'worker'", "upgrade changed the principals differently"],
  [`INSERT INTO account_grants VALUES('${BROKER.workerPrincipalId}', 'admin', 'installation', NULL, '${APPLIED}')`, "upgraded worker installation grants other access"],
  ["UPDATE principal_credentials SET status = 'active' WHERE kind = 'owner_session'", "former credentials are not revoked as they were"],
  [`UPDATE principal_credentials SET revoked_at = '${at(101)}'`, "former credentials are not revoked as they were"],
  ["UPDATE principal_credentials SET label = 'other'", "former credentials are not revoked as they were"],
  ["DELETE FROM principal_credentials", "former credentials are not revoked as they were"],
  ["UPDATE remote_worker_project_grants SET revoked_at = NULL", "former worker grant is not revoked as it was"],
  [`UPDATE remote_worker_project_grants SET revoked_at = '${at(101)}'`, "former worker grant is not revoked as it was"],
  ["UPDATE remote_worker_project_grants SET preset_ids_json = '[]'", "former worker grant is not revoked as it was"],
  ["DELETE FROM knowledge_projects", "upgrade created other projects"],
  [`INSERT INTO knowledge_projects VALUES('${uuid(93)}', 'Other', 'active')`, "upgrade created other projects"],
  // Each of the two under the name of the other subject.
  [`UPDATE knowledge_projects SET name = 'Cutover remote' WHERE id = '${MAPPING.localProjectId}'`, "upgrade created other projects"],
  [`UPDATE knowledge_projects SET name = 'synthetic-worker' WHERE id = '${MAPPING.remoteProjectId}'`, "upgrade created other projects"],
  ["UPDATE projects SET port = 1", "upgrade changed the local registration"],
  ["UPDATE projects SET parent_project_id = NULL", "local registration has another project"],
  [`UPDATE remote_project_identities SET parent_project_id = '${MAPPING.localProjectId}'`, "remote project has another project"],
  ["UPDATE remote_project_identities SET incarnation = 0", "remote project has another project"],
  ["UPDATE remote_project_identities SET status = 'revoked'", "upgrade changed the remote project"],
  ["UPDATE project_mapping_journal SET basis = 'accepted_binding' WHERE subject_kind = 'remote_identity'", "upgrade journal records another mapping"],
  [`UPDATE project_mapping_journal SET plan_hash = '${"e".repeat(64)}'`, "upgrade journal records another mapping"],
  ["DELETE FROM project_mapping_journal WHERE subject_kind = 'registration'", "upgrade journal records another mapping"],
  ["INSERT INTO remote_verification_requests VALUES('request')", "upgraded worker installation has remote work"],
  ["INSERT INTO remote_verification_attempts VALUES('attempt')", "upgraded worker installation has remote work"],
  [`UPDATE controller_settings SET updated_at = '${at(101)}' WHERE key = 'authentication'`, "authentication policy was changed"],
  ["UPDATE controller_settings SET value_json = '{\"mode\":\"open\",\"token\":null,\"generation\":2}' WHERE key = 'authentication'", "authentication policy was changed"],
];

test("both roles are refused when the upgrade left other rows", async () => {
  for (const [change, problem] of KEPT) for (const seed of ROLES) await assert.rejects(verifyAfter(seed, false, change), refused(problem));
});

test("a registration excuses none of the same rows", async () => {
  for (const [change, problem] of KEPT) await assert.rejects(verifyAfter(BROKER, true, change), refused(problem));
});

test("the broker's old token and caller stay revoked before and after the registration", async () => {
  for (const registered of [false, true]) for (const [change, problem] of [
    ["UPDATE principal_credentials SET status = 'active', revoked_at = NULL WHERE kind = 'worker_token'", "former credentials are not revoked as they were"],
    [`UPDATE principal_credentials SET last_used_at = '${at(150)}' WHERE kind = 'worker_token'`, "former credentials are not revoked as they were"],
    [`UPDATE principal_credentials SET principal_id = '${BROKER.ownerId}' WHERE kind = 'worker_token'`, "former credentials are not revoked as they were"],
    ["UPDATE remote_principal_project_grants SET revoked_at = NULL", "former caller grants are not revoked as they were"],
    ["DELETE FROM remote_principal_project_grants", "former caller grants are not revoked as they were"],
  ]) await assert.rejects(verifyAfter(BROKER, registered, change), refused(problem));
  await assert.rejects(verifyAfter(IMPORTED, false, `INSERT INTO remote_principal_project_grants VALUES('${IMPORTED.ownerId}', 'cutover-remote', '[]', '${APPLIED}')`),
    refused("former caller grants are not revoked as they were"));
});

test("an unregistered worker stays at generation 0 with its principal and nothing else", async () => {
  for (const seed of ROLES) for (const [change, problem] of [
    ["UPDATE remote_workers SET generation = 1", "upgrade changed the worker differently"],
    ["UPDATE remote_workers SET principal_id = NULL", "upgrade changed the worker differently"],
    [`UPDATE remote_workers SET registered_at = '${REGISTERED}'`, "upgrade changed the worker differently"],
    [`INSERT INTO remote_worker_projects VALUES('cutover-worker', '${MAPPING.remoteProjectId}', '[]')`, "unregistered worker has a project"],
    [`INSERT INTO controller_audit_events(event_type, actor, details_json, created_at) VALUES('remote.worker_registered', 'installation', '{}', '${REGISTERED}')`, "unregistered worker has a registration event"],
  ]) await assert.rejects(verifyAfter(seed, false, change), refused(problem));
  await assert.rejects(verifyAfter(BROKER, true, null, { registered: false }), refused("upgrade changed the worker differently"));
});

test("a registered worker has exactly the first registration, for the mapped remote project", async () => {
  const stored = "registered worker is stored differently", projects = "registered worker has other projects or presets", event = "registered worker has no single registration event";
  for (const [change, problem] of [
    ["UPDATE remote_workers SET registered_at = NULL", "registered worker has no registration after the upgrade"],
    [`UPDATE remote_workers SET registered_at = '${at(99)}'`, "registered worker has no registration after the upgrade"],
    ["UPDATE remote_workers SET generation = 2", stored],
    [`UPDATE remote_workers SET principal_id = '${BROKER.workerPrincipalId}'`, stored],
    [`UPDATE remote_workers SET account_id = '${BROKER.ownerId}'`, stored],
    ["UPDATE remote_workers SET registered_by = 'operator'", stored],
    ["UPDATE remote_workers SET status = 'revoked'", stored],
    [`UPDATE remote_workers SET last_contact_at = '${at(202)}'`, stored],
    ["DELETE FROM remote_worker_projects", projects],
    [`UPDATE remote_worker_projects SET project_id = '${MAPPING.localProjectId}'`, projects],
    ["UPDATE remote_worker_projects SET preset_ids_json = '[\"node:lint\"]'", projects],
    [`INSERT INTO remote_worker_projects VALUES('cutover-worker', '${MAPPING.localProjectId}', '["node:test"]')`, projects],
    ["DELETE FROM controller_audit_events WHERE event_type = 'remote.worker_registered'", event],
    ["INSERT INTO controller_audit_events(event_type, actor, details_json, created_at) SELECT event_type, actor, details_json, created_at FROM controller_audit_events WHERE event_type = 'remote.worker_registered'", event],
    ["UPDATE controller_audit_events SET actor = 'operator' WHERE event_type = 'remote.worker_registered'", event],
    [`UPDATE controller_audit_events SET created_at = '${at(199)}' WHERE event_type = 'remote.worker_registered'`, event],
    ["UPDATE controller_audit_events SET details_json = '{' WHERE event_type = 'remote.worker_registered'", "registration event is unreadable"],
    ["UPDATE controller_audit_events SET details_json = replace(details_json, '\"closedAttempts\":0', '\"closedAttempts\":1') WHERE event_type = 'remote.worker_registered'", "registration event records another registration"],
  ]) await assert.rejects(verifyAfter(BROKER, true, change), refused(problem));
  await assert.rejects(verifyAfter(BROKER, false, null, { registered: true }), refused("registered worker has no registration after the upgrade"));
});
