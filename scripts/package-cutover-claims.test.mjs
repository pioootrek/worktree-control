import { test } from "node:test";
import assert from "node:assert/strict";
import { createRequire } from "node:module";
import { safeFailure } from "./package-archive-baselines.mjs";
import { checkClaims, checkLeases, checkQuarantined, checkSeeded, checkUpgraded, claimRecords, cutoverFacts, planCheck, quarantineInstants, restoreQuarantined } from "./package-cutover-claims.mjs";
import { FENCE_REFUSED } from "./package-cutover-return.mjs";

// The checkout's own driver, as in the runtime's test: the queries under test run on a real database in memory.
const Database = createRequire(import.meta.url)("better-sqlite3");

/** A failure with exactly this text, which the entry would also report as it is. */
const refused = problem => {
  const message = `archive: ${problem}`;
  assert.equal(safeFailure(new Error(message)), message);
  return { message };
};

const uuid = digit => `00000000-0000-4000-8000-${String(digit).padStart(12, "0")}`;
const token = (prefix, digit) => `${prefix}_${uuid(digit)}_${"a".repeat(64)}`;
const START = Date.parse("2027-01-01T10:00:00.000Z"), at = seconds => new Date(START + seconds * 1_000).toISOString();
const AGENT_OWNER = `agent:mcp:${uuid(99)}`, HUMAN = "local-user";
const registrations = { A: uuid(1), B: uuid(2), C: uuid(3), D: uuid(4), E: uuid(5) };
const SEED = { registrations, owner: token("wts", 11), agent: token("wts", 12), installation: token("wsi", 13) };
const POLICY = { mode: "token", generation: 1, token: { id: uuid(13), prefix: `wsi_${uuid(13)}`, verifierHash: "b".repeat(64), createdAt: at(0) } };
/** After the end of D and before the end of E. */
const NOW = at(100), APPLIED = at(110), STEP = at(111), QUARANTINED = at(105);

/** The columns of 0.2.0 that the case reads, filled as its seed leaves them: start, lease and release in seconds. */
function seededDatabase() {
  const db = new Database(":memory:");
  db.exec(`CREATE TABLE reservations(id TEXT PRIMARY KEY, project_id TEXT, worktree_path TEXT, kind TEXT, owner TEXT, reason TEXT, created_at TEXT, expires_at TEXT, maximum_expires_at TEXT,
      token_hash TEXT, idempotency_key TEXT, released_at TEXT, released_by TEXT, principal_id TEXT, credential_id TEXT, request_fingerprint TEXT, provider_bound INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE audit_events(id INTEGER PRIMARY KEY AUTOINCREMENT, project_id TEXT, event_type TEXT, actor TEXT, details_json TEXT, created_at TEXT);
    CREATE TABLE principal_credentials(id TEXT PRIMARY KEY, kind TEXT, token_prefix TEXT, status TEXT, revoked_at TEXT);
    CREATE TABLE controller_settings(key TEXT PRIMARY KEY, value_json TEXT, updated_at TEXT);
    CREATE TABLE controller_audit_events(id INTEGER PRIMARY KEY AUTOINCREMENT, event_type TEXT, created_at TEXT);`);
  const insert = db.prepare(`INSERT INTO reservations(id, project_id, worktree_path, kind, owner, reason, created_at, expires_at, maximum_expires_at, token_hash, idempotency_key, released_at, released_by)
    VALUES(?, ?, ?, ?, ?, 'synthetic', ?, ?, ?, ?, ?, ?, ?)`);
  const audit = db.prepare("INSERT INTO audit_events(project_id, event_type, actor, details_json, created_at) VALUES(?, ?, ?, ?, ?)");
  for (const [index, [name, start, seconds, end, by, event]] of [
    ["A", 0, null, 1, HUMAN, "released"], ["A", 2, null, 3, HUMAN, "force_released"], ["B", 4, null, null, null, null],
    ["C", 5, 30, 37, "system:expiry", "expired"], ["C", 37, null, 38, HUMAN, "released"], ["E", 39, 1_800, null, null, null], ["D", 41, 30, null, null, null],
  ].entries()) {
    const id = uuid(20 + index), project = registrations[name], owner = seconds ? AGENT_OWNER : HUMAN, [created, released] = [at(start), end === null ? null : at(end)];
    const [expires, maximum] = seconds ? [at(start + seconds), at(start + 28_800)] : [null, null];
    insert.run(id, project, `/repos/${name}`, seconds ? "agent" : "human", owner, created, expires, maximum, seconds ? "c".repeat(64) : null, seconds ? `claims-${name}` : null, released, by);
    audit.run(project, "reservation.acquired", owner, JSON.stringify({ id, projectId: project, worktreePath: `/repos/${name}`, kind: seconds ? "agent" : "human", owner, reason: "synthetic",
      createdAt: created, expiresAt: expires, maximumExpiresAt: maximum }), created);
    if (event) audit.run(project, `reservation.${event}`, by, JSON.stringify({ id }), released);
  }
  audit.run(registrations.E, "worktree.launched", AGENT_OWNER, "{}", at(39));
  const credential = db.prepare("INSERT INTO principal_credentials VALUES(?, ?, ?, 'active', NULL)");
  credential.run(uuid(11), "owner_session", `wts_${uuid(11)}`);
  credential.run(uuid(12), "agent_token", `wts_${uuid(12)}`);
  db.prepare("INSERT INTO controller_settings VALUES('authentication', ?, ?)").run(JSON.stringify(POLICY), at(0));
  return db;
}
const seeded = () => claimRecords(seededDatabase());
/** What the upgrade does to these rows, and what it records. */
function upgradeDatabase(db) {
  db.exec(`CREATE TABLE schema_migrations(version INTEGER, name TEXT, applied_at TEXT);
    CREATE TABLE upgrade_marker(singleton INTEGER, state TEXT, changed_at TEXT);
    CREATE TABLE registration_claim_slots(registration_id TEXT, claim_id TEXT);
    INSERT INTO schema_migrations VALUES(60, 'registration-claim-slots', '${at(112)}'),(61, 'claim-cutover', '${STEP}');
    INSERT INTO upgrade_marker VALUES(1, 'complete', '${APPLIED}');
    UPDATE reservations SET released_at = '${STEP}', released_by = 'system:claim-cutover' WHERE released_at IS NULL;
    UPDATE principal_credentials SET status = 'revoked', revoked_at = coalesce(revoked_at, '${APPLIED}');`);
  return db;
}
/** What `auth fence resume --mode token` of 0.2.0 does to them. */
function quarantineDatabase(db) {
  db.exec(`UPDATE reservations SET released_at = coalesce(released_at, '${QUARANTINED}');
    UPDATE principal_credentials SET status = 'revoked', revoked_at = coalesce(revoked_at, '${QUARANTINED}');
    INSERT INTO controller_audit_events(event_type, created_at) VALUES('authentication.token_generated', '${at(0)}'),('authentication.security_quarantined', '${QUARANTINED}');`);
  db.prepare("UPDATE controller_settings SET value_json = ?, updated_at = ?").run(JSON.stringify({ mode: "token", generation: 2, token: null }), QUARANTINED);
  return db;
}
/** The records with one row of one registration changed; `index` counts its rows. */
const withRow = (records, name, index, change) => {
  const row = records.reservations.filter(each => each.project_id === registrations[name])[index];
  return { ...records, reservations: records.reservations.map(each => each === row ? { ...each, ...change } : each) };
};

test("the records hold every column of the claims, their own events only, and the stored policy", () => {
  const { reservations, audits, credentials, policy } = seeded();
  assert.deepEqual([reservations.length, audits.length, credentials.length, policy.length], [7, 11, 2, 1]);
  assert.equal(Object.keys(reservations[0]).length, 17);
  assert.ok(audits.every(row => row.event_type.startsWith("reservation.")));
  assert.deepEqual(reservations.filter(row => row.released_at === null).map(row => row.project_id), [registrations.B, registrations.E, registrations.D]);
});

test("the seed is seven claims with their events and two active credentials", () => {
  const records = seeded(), checked = (change, seed = SEED, now = NOW) => () => checkSeeded({ ...records, ...change }, seed, now), row = (...change) => checked(withRow(records, ...change));
  checked({})();
  assert.throws(checked({}, { ...SEED, registrations: { ...registrations, E: registrations.D } }), refused("claims seed names other registrations"));
  assert.throws(checked({ reservations: records.reservations.slice(1) }), refused("seeded installation holds another number of claims"));
  assert.throws(row("A", 0, { project_id: registrations.B }), refused("seeded registration holds another number of claims"));
  assert.throws(row("B", 0, { reason: null }), refused("seeded claim is incomplete"));
  for (const change of [{ kind: "agent" }, { owner: AGENT_OWNER }]) assert.throws(row("B", 0, change), refused("seeded claim has another kind or owner"));
  assert.throws(row("E", 0, { owner: HUMAN }), refused("seeded claim has another kind or owner"));
  for (const change of [{ provider_bound: 1 }, { principal_id: "p" }, { credential_id: "c" }]) assert.throws(row("D", 0, change), refused("seeded claim is bound to an account"));
  for (const change of [{ token_hash: null }, { idempotency_key: null }, { maximum_expires_at: at(42) }]) assert.throws(row("D", 0, change), refused("seeded agent claim has no lease"));
  for (const expires of [70, 73]) assert.throws(row("D", 0, { expires_at: at(expires) }), refused("seeded agent claim has another lifetime"));
  assert.throws(row("B", 0, { expires_at: at(60) }), refused("seeded human claim has a lease"));
  assert.throws(row("D", 0, { released_at: at(80), released_by: "system:expiry" }), refused("seeded open claim was released"));
  for (const change of [{ released_by: HUMAN }, { released_by: null }, { released_at: at(4) }]) assert.throws(row("C", 0, change), refused("seeded claim was released differently"));
  assert.throws(row("A", 0, { released_at: at(3) }), refused("seeded claims of one registration overlap"));
});

test("the seed's events and credentials are exactly those of its claims", () => {
  const records = seeded(), checked = (change, now = NOW) => () => checkSeeded({ ...records, ...change }, SEED, now);
  const events = change => checked({ audits: change(records.audits) }), other = refused("seeded claims have other events");
  assert.throws(events(rows => rows.slice(0, -1)), other);
  assert.throws(events(rows => [...rows, { ...rows.at(-1), event_type: "reservation.renewed" }]), other);
  assert.throws(events(rows => rows.map(row => row.event_type === "reservation.expired" ? { ...row, actor: HUMAN } : row)), other);
  assert.throws(events(rows => rows.map(row => row.event_type === "reservation.force_released" ? { ...row, event_type: "reservation.released" } : row)), other);
  assert.throws(events(rows => rows.map((row, index) => index ? row : { ...row, details_json: "{" })), refused("seeded claim event is unreadable"));
  assert.throws(events(rows => [...rows, { ...rows[0], project_id: uuid(9) }]), refused("seeded installation holds other claim events"));
  // Swept one second before its end: the rows still agree with their events.
  assert.throws(checked(withRow(records, "C", 0, { released_at: at(34) })), refused("swept claim was released before its end"));
  assert.throws(checked({}, at(70)), refused("unswept claim has not expired"));
  const credentials = change => checked({ credentials: records.credentials.map((row, index) => index ? row : { ...row, ...change }) });
  assert.throws(credentials({ status: "revoked", revoked_at: at(1) }), refused("seeded installation holds a revoked credential"));
  for (const change of [{ kind: "worker_token" }, { token_prefix: "wts_other" }]) assert.throws(credentials(change), refused("seeded credential is not stored"));
});

test("the unswept lease has ended and the long one has not", () => {
  const { reservations } = seeded(), checked = now => () => checkLeases(reservations, registrations, now);
  checked(at(71))();
  checked(at(1_838))();
  for (const now of [at(70), null]) assert.throws(checked(now), refused("unswept claim has not expired"));
  assert.throws(checked(at(1_839)), refused("live claim has expired"));
  assert.throws(() => checkLeases([], registrations, NOW), refused("unswept claim has not expired"));
});

/** The candidate's answer and stored payload for `open` claims, with `change` applied to both reviews. */
function planOf({ open, tokenStored, revoked = 0 }, change = () => {}) {
  const counts = { A: [2, 0], B: [1, 1], C: [2, 0], D: [1, 1], E: [1, 1] }, active = revoked ? 0 : 1;
  const review = {
    authority: {
      reservations: { active: open, released: 7 - open, releases: open }, claimSlots: { active: 0, empty: 0, releases: 0 },
      credentials: [["agent_token", active, revoked], ["owner_session", active, revoked], ["worker_token", 0, 0]].map(([kind, live, ended]) => ({ kind, active: live, revoked: ended, revokedWithoutTime: 0, revokes: live })),
    },
    mapping: { registrations: Object.entries(counts).map(([name, [all, held]]) => ({ id: registrations[name], inventory: { vaultRecords: 0, reservations: all, activeReservations: open ? held : 0, testRuns: 0, environmentProfiles: 1 } })) },
    authentication: { policy: "keep", mode: "token", tokenStored },
  };
  const plan = { review, decisions: {}, acts: ["Another line.",
    `Running work is interrupted: ${open} active claim(s) or reservation(s) released (${7 - open} already released); 0 remote request(s) cancelled (pending 0, assigned 0); 0 remote attempt(s) set to cancel_requested (assigned 0, preparing 0, running 0).`,
    "Claim slots: 0 active claim(s) released (0 slot(s) already empty); every released slot advances its version, so no earlier claim is live afterwards.",
    `Kept unchanged: the authentication mode token and ${tokenStored ? "the installation token" : "the absence of an installation token"}.`] };
  const payload = { review, decisions: {}, acts: [
    { kind: "revoke_credentials", payload: { kinds: ["agent_token", "owner_session", "worker_token"] } },
    { kind: "release_running_work", payload: { reservations: "release_active", remoteRequests: ["pending", "assigned"], remoteAttempts: ["assigned", "preparing", "running"], testRuns: ["queued", "running"] } },
  ] };
  change(plan, payload);
  return [plan, payload];
}

test("the plan counts three open claims, or none after the quarantine, and says so", () => {
  const released = { open: 3, tokenStored: true }, before = seeded();
  planCheck(registrations, before, released)(...planOf(released));
  const quarantined = { open: 0, tokenStored: false }, after = claimRecords(quarantineDatabase(seededDatabase()));
  planCheck(registrations, after, quarantined)(...planOf({ ...quarantined, revoked: 1 }));
  assert.throws(() => planCheck(registrations, after, quarantined)(...planOf(released)), refused("candidate reviews other claims"));

  for (const [problem, change] of [
    ["candidate plan file holds another review", (plan, payload) => { payload.review = {}; }],
    ["candidate plan file holds another review", plan => { plan.decisions = { mapping: {} }; }],
    ["candidate reviews other claims", ({ review }) => { review.authority.reservations.released = 3; }],
    ["candidate reviews other claims", ({ review }) => { delete review.authority; }],
    ["candidate reviews a claim slot before its step", ({ review }) => { review.authority.claimSlots.empty = 5; }],
    ["candidate reviews other credentials", ({ review }) => { review.authority.credentials[0].revokes = 0; }],
    ["candidate reviews another authentication policy", ({ review }) => { review.authentication.tokenStored = false; }],
    ["candidate reviews other registrations", ({ review }) => { review.mapping.registrations.pop(); }],
    ["candidate inventory counts other claims", ({ review }) => { review.mapping.registrations[3].inventory.activeReservations = 0; }],
    ["candidate inventory counts other claims", ({ review }) => { review.mapping.registrations[0].id = uuid(9); }],
    ["candidate plan has no acts", (plan, payload) => { delete payload.acts; }],
    ["candidate plan releases other work", (plan, payload) => { payload.acts.pop(); }],
    ["candidate plan revokes other credentials", (plan, payload) => { payload.acts[0].payload.kinds = ["agent_token"]; }],
    ["candidate plan converts the authentication mode", (plan, payload) => { payload.acts.push({ kind: "convert_legacy_authentication", payload: {} }); }],
    ...[1, 2, 3].map(line => ["candidate does not tell the operator what happens to the claims", plan => { plan.acts.splice(line, 1); }]),
  ]) assert.throws(() => planCheck(registrations, before, released)(...planOf(released, change)), refused(problem));
});

test("an upgrade releases the open claims in the name and at the instant of step 61 and changes no other", () => {
  const before = seeded(), db = upgradeDatabase(seededDatabase()), after = claimRecords(db), facts = cutoverFacts(db);
  assert.deepEqual(facts, { released: STEP, applied: APPLIED, claimed: 0 });
  const checked = (change, recorded = {}) => () => checkUpgraded(before, { ...after, ...change }, { ...facts, ...recorded });
  checked({})();
  const claims = refused("upgrade changed the claims differently");
  for (const [name, index, change] of [["B", 0, { released_by: null }], ["D", 0, { released_at: APPLIED }], ["D", 0, { expires_at: at(200) }], ["E", 0, { token_hash: null }],
    ["A", 0, { released_by: "system:claim-cutover" }], ["C", 0, { released_at: STEP }]]) assert.throws(checked(withRow(after, name, index, change)), claims);
  assert.throws(checked({ reservations: after.reservations.slice(1) }), claims);
  assert.throws(checked({ audits: after.audits.slice(1) }), refused("upgrade changed the claim events"));
  assert.throws(checked({ policy: [{ ...after.policy[0], updated_at: STEP }] }), refused("upgrade changed the authentication policy"));
  for (const change of [{ status: "active" }, { revoked_at: STEP }, { token_prefix: "other" }]) {
    assert.throws(checked({ credentials: after.credentials.map((row, index) => index ? row : { ...row, ...change }) }), refused("former credentials were not revoked as they were"));
  }
  assert.throws(checked({}, { claimed: 1 }), refused("upgraded database holds a live claim"));
  for (const recorded of [{ released: null }, { applied: null }]) assert.throws(checked({}, recorded), refused("upgraded database does not record its run"));
});

test("an upgrade without a completed marker, or with a live slot, is read as such", () => {
  const db = upgradeDatabase(seededDatabase());
  db.exec("UPDATE upgrade_marker SET state = 'pending'; DELETE FROM schema_migrations WHERE version = 61; INSERT INTO registration_claim_slots VALUES('a', NULL),('b', 'claim');");
  assert.deepEqual(cutoverFacts(db), { released: null, applied: null, claimed: 1 });
});

test("the quarantine closes the open claims without a name, and a later upgrade changes none of the seven", () => {
  const before = seeded(), db = quarantineDatabase(seededDatabase()), after = claimRecords(db), instants = quarantineInstants(db);
  const checked = (change, times = instants) => () => checkQuarantined(before, { ...after, ...change }, times);
  checked({})();
  assert.equal(after.reservations.filter(row => row.released_by === null && row.released_at === QUARANTINED).length, 3);
  for (const times of [[], [QUARANTINED, QUARANTINED], [null]]) assert.throws(checked({}, times), refused("released quarantine recorded no single event"));
  assert.throws(checked(withRow(after, "B", 0, { released_by: "local-cli" })), refused("released quarantine changed the claims differently"));
  assert.throws(checked({ audits: [] }), refused("released quarantine changed the claim events"));
  assert.throws(checked({ credentials: before.credentials }), refused("former credentials were not revoked as they were"));
  assert.throws(checked({ policy: before.policy }), refused("released quarantine left another authentication policy"));
  assert.throws(checked({ policy: [] }), refused("installation has no single authentication policy"));

  const upgraded = claimRecords(upgradeDatabase(db)), facts = cutoverFacts(db);
  checkUpgraded(after, upgraded, facts);
  assert.ok(upgraded.reservations.every(row => row.released_by !== "system:claim-cutover"));
  assert.throws(() => checkUpgraded(after, withRow(upgraded, "B", 0, { released_by: "system:claim-cutover" }), facts), refused("upgrade changed the claims differently"));
});

/** A new instance in memory: the restore brings the seeded database back and the resume quarantines it. */
function releasedInstallation(answers = {}) {
  const PREFLIGHT = "d".repeat(64), commands = [], json = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" });
  let db = null;
  const usual = {
    "backup restore": () => { db = seededDatabase(); return { status: 0, stdout: "Backup restored.\n", stderr: "" }; },
    "auth status": () => ({ status: 1, stdout: "", stderr: `${FENCE_REFUSED}\n` }),
    "auth fence inspect": () => json({ code: "security_fence_recovery_required", trusted: false, establishmentAllowed: false, schemaVersion: 49, preflight: PREFLIGHT }),
    "auth fence resume": () => { quarantineDatabase(db); return json({ code: "security_fence_current", trusted: true, changed: true, quarantined: true, schemaVersion: 49 }); },
  };
  const ctx = {
    instance: async name => ({ name }),
    run: async (pkg, instance, args) => {
      const name = Object.keys(usual).find(each => args.join(" ").startsWith(each));
      commands.push([pkg, ...args]);
      return (answers[name] ?? usual[name])({ ...usual, json, database: () => db });
    },
    read: async (instance, query) => query(db),
  };
  return { ctx, commands, PREFLIGHT };
}

test("the release restores its backup, resumes in token mode and issues no token", async () => {
  const { ctx, commands, PREFLIGHT } = releasedInstallation(), { instance, records } = await restoreQuarantined(ctx, "quarantined", { path: "/root/backup" }, seeded());
  assert.equal(instance.name, "quarantined");
  assert.deepEqual(records, claimRecords(quarantineDatabase(seededDatabase())));
  assert.deepEqual(commands, [["backup", "restore", "/root/backup"], ["auth", "status"], ["auth", "fence", "inspect"], ["auth", "fence", "resume", "--expect", PREFLIGHT, "--mode", "token"]].map(args => ["0.2.0", ...args]));
});

test("a restore or a resume with another outcome stops the control", async () => {
  const restored = answers => restoreQuarantined(releasedInstallation(answers).ctx, "quarantined", { path: "/root/backup" }, seeded());
  const failed = () => ({ status: 1, stdout: "", stderr: "private\n" });
  await assert.rejects(restored({ "backup restore": failed }), refused("released version did not restore the backup"));
  await assert.rejects(restored({ "backup restore": usual => { const answer = usual["backup restore"](); usual.database().exec("DELETE FROM audit_events"); return answer; } }), refused("restored claims differ from those before the upgrade"));
  await assert.rejects(restored({ "auth status": failed }), refused("restored installation was not fenced"));
  await assert.rejects(restored({ "auth fence inspect": ({ json }) => json({ code: "security_fence_current", trusted: true }) }), refused("restored fence is not in its expected state"));
  await assert.rejects(restored({ "auth fence resume": failed }), refused("restored fence resume failed"));
  await assert.rejects(restored({ "auth fence resume": ({ json }) => json({ code: "security_fence_current", trusted: true, changed: false }) }), refused("restored fence was not resumed"));
  // It reports the quarantine but left the claims open.
  await assert.rejects(restored({ "auth fence resume": ({ json }) => json({ code: "security_fence_current", trusted: true, changed: true, quarantined: true, schemaVersion: 49 }) }), refused("released quarantine recorded no single event"));
});

test("only 0.2.0 is a baseline, and nothing runs for another", async () => {
  for (const baseline of ["0.1.1", undefined]) await assert.rejects(checkClaims({}, baseline), refused("unsupported claims baseline"));
});
