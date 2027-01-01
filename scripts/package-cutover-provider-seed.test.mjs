import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, stat } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { seedProvider, snapshotProvider, verifyProviderPlan, verifyProviderUpgrade } from "./package-cutover-provider-seed.mjs";
import { observe } from "./package-cutover-rows.mjs";

const refusal = message => error => {
  assert.equal(error.message, `archive: ${message}`);
  assert.equal(safeFailure(error), error.message);
  return true;
};
const secret = letter => letter.repeat(64);
const identity = letter => `wts_${randomUUID()}_${secret(letter)}`, installation = () => `wsi_${randomUUID()}_${secret("c")}`;
/** Names a repository that no process has made. */
const repository = async (home, name) => join(home, "repos", name);

/** Just enough of the released CLI and its API for the seed. `faults.command` and `faults.http` replace one answer. */
async function fakeRelease(t, faults = {}) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-provider-seed-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const instance = Object.freeze({ home: join(root, "home") }), entry = join(root, "provider", "dist", "index.js");
  await mkdir(instance.home, { mode: 0o700 });
  const ids = { owner: randomUUID(), human: randomUUID(), agent: randomUUID(), knowledge: randomUUID(), runtime: randomUUID() };
  const tokens = { owner: identity("a"), agent: identity("b"), installation: installation() };
  const calls = [], inputs = [], registrations = [];
  const membership = input => ({ principalId: input.principalId, scope: input.scope, role: input.role, revision: 1, revokedAt: null });
  const answers = {
    "identity bootstrap-owner": () => ({ principalId: ids.owner, token: tokens.owner }), "identity create-agent": () => ({ principal: { id: ids.agent } }),
    "identity issue-agent-token": () => ({ token: tokens.agent }), "identity create-knowledge-project": () => ({ project: { id: ids.knowledge } }),
    "identity grant-knowledge": () => ({}), "auth token generate": () => ({ token: tokens.installation }), "auth mode set": () => ({ configuredMode: "better-auth" }),
    "auth provider configure": () => ({ configured: true, configurationRestartRequired: false }),
    "auth provider human": () => ({ principal: { id: ids.human, kind: "human", status: "active" } }),
    "auth provider knowledge-access": membership, "auth provider runtime-access": membership,
    "auth provider enroll": (_, args) => ({ principalId: args[args.indexOf("--principal-id") + 1], enrolled: true }),
  };
  let serving = false;
  const ctx = Object.freeze({ root,
    async run(pkg, target, args, env = {}) {
      assert.deepEqual([pkg, target, serving], ["0.2.0", instance, false]);
      const at = args.indexOf("--input-file"), file = at < 0 ? null : args[at + 1];
      let input;
      if (file) {
        const [own, parent] = [await stat(file), await stat(dirname(file))];
        assert.deepEqual([own.mode & 0o777, own.nlink, parent.mode & 0o777, dirname(dirname(file))], [0o600, 1, 0o700, root]);
        input = JSON.parse(await readFile(file, "utf8"));
        inputs.push(input);
      }
      const step = args.slice(0, args[0] === "identity" ? 2 : 3).join(" ");
      calls.push([file ? args.slice(0, at) : args, env]);
      const fault = faults.command?.(step, args);
      if (fault) return fault;
      return { status: 0, stdout: JSON.stringify(answers[step](input, args)), stderr: "" };
    },
    async serve(pkg, target, extra, action) {
      assert.deepEqual([pkg, target, extra], ["0.2.0", instance, []]);
      const server = createServer((request, response) => {
        let body = "";
        request.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => {
          registrations.push([request.method, request.url, request.headers.authorization, JSON.parse(body)]);
          const { status, text } = faults.http ?? { status: 201, text: JSON.stringify({ project: { id: ids.runtime } }) };
          response.writeHead(status).end(text);
        });
      });
      await new Promise(accept => server.listen(0, "127.0.0.1", accept));
      serving = true;
      calls.push("serve");
      try { return await action({ url: `http://127.0.0.1:${server.address().port}` }); }
      finally { serving = false; await new Promise(accept => { server.close(accept); server.closeAllConnections(); }); }
    } });
  return { ctx, instance, entry, ids, tokens, calls, inputs, registrations, run: (module = entry) => seedProvider(ctx, instance, module, { repository }) };
}

test("the seed uses released commands alone and returns the accounts and tokens", async t => {
  const { ctx, instance, entry, ids, tokens, calls, inputs, registrations, run } = await fakeRelease(t);
  const seed = await run(), { owner, human } = seed;
  assert.deepEqual(seed, { owner: { id: ids.owner, email: "provider-owner@example.test", password: owner.password },
    human: { id: ids.human, email: "provider-human@example.test", password: human.password },
    agent: { id: ids.agent, token: tokens.agent }, ownerToken: tokens.owner, installationToken: tokens.installation });
  assert.ok([owner, human].every(({ password }) => /^[A-Za-z0-9_-]{32}$/.test(password)));
  assert.notEqual(owner.password, human.password);

  const asOwner = { WORKTREE_CONTROL_OWNER_TOKEN: tokens.owner }, provider = (...args) => [["auth", "provider", ...args], {}];
  assert.deepEqual(calls, [
    [["identity", "bootstrap-owner"], {}], [["identity", "create-agent"], asOwner],
    [["identity", "issue-agent-token", "--principal-id", ids.agent, "--label", "provider"], asOwner],
    [["identity", "create-knowledge-project", "--name", "Synthetic provider"], asOwner],
    [["identity", "grant-knowledge", "--principal-id", ids.agent, "--project-id", ids.knowledge, "--permissions", "knowledge:read"], asOwner],
    [["auth", "token", "generate"], {}], "serve",
    provider("configure"), provider("human", "create"), provider("knowledge-access", "set"), provider("runtime-access", "set"),
    provider("enroll", "--principal-id", ids.owner), provider("enroll", "--principal-id", ids.human), [["auth", "mode", "set", "better-auth"], {}],
  ]);
  assert.deepEqual(registrations, [["POST", "/api/projects", `Bearer ${tokens.installation}`,
    { name: "synthetic-provider", repositoryPath: join(instance.home, "repos", "provider"), port: 21_873, launchPreset: "node" }]]);
  assert.deepEqual(inputs, [
    { module: entry, origin: "https://controller.test", signingSecret: { kind: "generate" } },
    { principalId: ids.human, scope: { kind: "knowledge-project", id: ids.knowledge }, expectedRevision: 0, role: "operator", permissions: ["knowledge:read", "knowledge:write"] },
    { principalId: ids.human, scope: { kind: "runtime-project", id: ids.runtime }, expectedRevision: 0, role: "reader", permissions: ["projects:read"] },
    { email: owner.email, name: "Synthetic owner", password: owner.password }, { email: human.email, name: "Synthetic human", password: human.password },
  ]);
  assert.deepEqual(await readdir(ctx.root), ["home"]);
});

test("a provider entry outside the private root is refused before any command", async t => {
  const { ctx, calls, run } = await fakeRelease(t);
  for (const entry of [null, "", "provider/index.js", ctx.root, dirname(ctx.root), `${ctx.root}-other/index.js`, join(ctx.root, "..", "index.js")]) {
    await assert.rejects(run(entry), refusal("provider seed entry is outside the private root"));
  }
  assert.deepEqual(calls, []);
});

test("a failed or wrong released answer ends the seed without its text and without the input files", async t => {
  const answer = value => ({ status: 0, stdout: JSON.stringify(value), stderr: "" }), failed = { status: 1, stdout: "secret", stderr: "secret" };
  for (const [step, result, message] of [
    ["identity bootstrap-owner", failed, "hop seed provider owner bootstrap failed"],
    ["identity bootstrap-owner", answer({ principalId: randomUUID(), token: "secret" }), "provider seed has no owner session"],
    ["identity create-agent", answer(null), "provider seed has no agent"],
    ["identity issue-agent-token", answer({ token: installation() }), "provider seed has no agent token"],
    ["identity create-knowledge-project", answer({ project: { id: "secret" } }), "provider seed has no Knowledge project"],
    ["identity grant-knowledge", failed, "hop seed provider agent grant failed"],
    ["auth token generate", answer({ token: identity("d") }), "provider seed has no installation token"],
    ["auth provider configure", failed, "hop seed provider configuration failed"],
    ["auth provider configure", answer({ configured: true, configurationRestartRequired: true }), "provider seed was not configured"],
    ["auth provider human", answer({ principal: { id: randomUUID(), kind: "owner", status: "active" } }), "provider seed has no second person"],
    ["auth provider human", answer(null), "provider seed has no second person"],
    ["auth provider knowledge-access", answer({ revision: 1 }), "provider seed knowledge membership was not stored"],
    ["auth provider runtime-access", answer(null), "provider seed runtime membership was not stored"],
    ["auth provider enroll", { status: 0, stdout: "secret", stderr: "" }, "hop seed provider owner enrollment returned no JSON"],
    ["auth provider enroll", answer({ principalId: "secret", enrolled: true }), "provider seed owner was not enrolled"],
    ["auth mode set", answer({ configuredMode: "token" }), "provider seed did not select the account mode"],
  ]) {
    const { ctx, run } = await fakeRelease(t, { command: current => current === step ? result : undefined });
    await assert.rejects(run(), refusal(message));
    assert.deepEqual(await readdir(ctx.root), ["home"]);
  }
  for (const [http, message] of [[{ status: 403, text: "secret" }, "hop seed provider registration was refused"], [{ status: 201, text: "{}" }, "provider seed has no registration"]]) {
    const { run } = await fakeRelease(t, { http });
    await assert.rejects(run(), refusal(message));
  }
});

const PASSED = "text:2026-01-02T03:04:05.678Z", AT = "text:2026-02-03T04:05:06.789Z", HASH = `text:${secret("e")}`;
/** When each person signed in, as stored and as the snapshot returns it. */
const SIGNED_IN = { owner: "text:2026-01-02T03:04:05.100Z", human: "text:2026-01-02T03:04:07.250Z" };
const SIGNED_IN_AT = { owner: Date.UTC(2026, 0, 2, 3, 4, 5, 100), human: Date.UTC(2026, 0, 2, 3, 4, 7, 250) };
const sha256 = value => createHash("sha256").update(value).digest("hex");
const SEED = Object.freeze({ owner: { id: randomUUID(), email: "provider-owner@example.test", password: "owner-password-value" },
  human: { id: randomUUID(), email: "provider-human@example.test", password: "human-password-value" },
  agent: { id: randomUUID(), token: identity("a") }, ownerToken: identity("b"), installationToken: installation() });
const EMPTY = ["authentication_ba_verification", "authentication_ba_two_factor", "authentication_ba_passkey", "authentication_totp_steps", "authentication_passkey_trust",
  "authentication_passkey_staged", "authentication_factor_contexts", "authentication_factor_budgets", "authentication_factor_receipts",
  "runtime_delegations", "remote_principal_project_grants", "remote_worker_project_grants"];
const GRANTS = ["knowledge_project_grants", "knowledge_role_bindings", "runtime_human_memberships"], REVISED = GRANTS.slice(1);

/** The tables of the released database as rows of encoded cells, after one sign-in of each person. */
function releasedTables() {
  const { owner, human, agent, ownerToken, installationToken } = SEED, people = [[owner, "subject-owner", SIGNED_IN.owner], [human, "subject-human", SIGNED_IN.human]];
  const common = { provider_id: "text:better-auth" }, project = "text:knowledge", registration = "text:runtime", first = { generation: "integer:1", policy_revision: "integer:1" };
  const stored = (token, principal, kind) => ({ id: `text:${token.split("_")[1]}`, principal_id: `text:${principal}`, kind: `text:${kind}`, verifier_hash: `text:${sha256(token)}`,
    status: "text:active", revoked_at: "null" });
  const person = mapper => people.map(([{ id, email }, subject, signedIn]) => mapper({ id, email, signedIn, subject: `text:${subject}`, session: `text:session-${subject}` }));
  return {
    schema_migrations: Array.from({ length: 49 }, (_, index) => ({ version: `integer:${index + 1}` })),
    knowledge_projects: [{ id: project }], projects: [{ id: registration }],
    remote_principals: [[owner.id, "owner"], [human.id, "human"], [agent.id, "agent"], ["installation", "installation"]].map(([id, kind]) => ({ id: `text:${id}`, kind: `text:${kind}`, status: "text:active" })),
    principal_credentials: [stored(ownerToken, owner.id, "owner_session"), stored(agent.token, agent.id, "agent_token")],
    controller_settings: [{ key: "text:other", value_json: "text:{}", updated_at: PASSED }, { key: "text:authentication", updated_at: PASSED,
      value_json: `text:${JSON.stringify({ generation: 2, mode: "better-auth", token: { id: installationToken.split("_")[1], verifierHash: sha256(installationToken) } })}` }],
    knowledge_project_grants: [[human.id, ["knowledge:read", "knowledge:write"]], [agent.id, ["knowledge:read"]]].map(([id, permissions]) => ({ principal_id: `text:${id}`, project_id: project,
      permissions_json: `text:${JSON.stringify(permissions)}`, revoked_at: "null" })),
    knowledge_role_bindings: [{ principal_id: `text:${human.id}`, project_id: project, role: "text:operator", revision: "integer:1", updated_at: PASSED, revoked_at: "null" }],
    runtime_human_memberships: [{ principal_id: `text:${human.id}`, project_id: registration, scope_kind: "text:runtime-project", role: "text:reader", permissions_json: "text:[\"projects:read\"]",
      revision: "integer:1", updated_at: PASSED, revoked_at: "null" }],
    authentication_provider_subjects: person(({ id, subject }) => ({ ...common, subject, principal_id: `text:${id}`, status: "text:active", revoked_at: "null" })),
    authentication_ba_user: person(({ email, subject }) => ({ id: subject, email: `text:${email}` })),
    authentication_ba_account: person(({ subject }) => ({ id: `${subject}-account`, accountId: subject, providerId: "text:credential", userId: subject, password: `${subject}-verifier` })),
    authentication_ba_session: person(({ subject, session }) => ({ id: session, token: `${session}-token`, userId: subject })),
    authentication_account_policies: person(({ subject }) => ({ ...common, subject, ...first, totp_selected: "integer:0", passkey_selected: "integer:0" })),
    authentication_session_evidence: person(({ subject, session, signedIn }) => ({ session_id: session, ...common, subject, method: "text:password", authenticated_at: signedIn,
      original_deadline: AT, ...first, credential: "null" })),
    authentication_session_issuance: person(({ session }) => ({ session_id: session, state: "text:may_publish", original_deadline: AT })),
    ...Object.fromEntries(EMPTY.map(name => [name, []])),
  };
}
/** The same database after the upgrade, before the candidate has started. */
function upgradedTables() {
  const tables = releasedTables(), owner = `text:${SEED.owner.id}`;
  tables.schema_migrations = Array.from({ length: 64 }, (_, index) => ({ version: `integer:${index + 1}` }));
  tables.remote_principals[0].kind = "text:human";
  tables.remote_principals.push({ id: "text:operator", kind: "text:operator", status: "text:active" });
  for (const row of tables.principal_credentials) Object.assign(row, { status: "text:revoked", revoked_at: AT });
  for (const name of GRANTS) for (const row of tables[name]) Object.assign(row, { revoked_at: AT }, REVISED.includes(name) ? { revision: "integer:2", updated_at: AT } : {});
  return Object.assign(tables, {
    upgrade_marker: [{ singleton: "integer:1", state: "text:complete", changed_at: AT, plan_hash: HASH }],
    account_grants: [{ account_id: owner, role: "text:admin", scope_kind: "text:installation", project_id: "null", granted_at: AT }],
    owner_continuity: [{ singleton: "integer:1", origin: "text:upgrade", owners: "integer:1", identity: owner, plan_hash: HASH, recorded_at: AT }],
    owner_continuity_members: [{ principal_id: owner, source_status: "text:active" }],
  });
}
/** A runtime that answers the one observation with these tables. Each table lists its rows in reverse if asked. */
const reading = (tables, reversed = false) => ({ async read(instance, query) {
  assert.deepEqual([instance, query], ["instance", observe]);
  return { version: 0, objects: [], tables: Object.entries(tables).map(([name, rows]) => {
    const columns = Object.keys(rows[0] ?? { id: null }), cells = rows.map(row => columns.map(column => row[column]));
    return { name, columns: columns.map(column => ({ name: column, key: 0 })), rows: reversed ? cells.reverse() : cells };
  }) };
} });
const changed = (make, change) => { const tables = make(); change(tables); return tables; };

test("the released snapshot needs both mappings, one session each and the seeded rights", async () => {
  const snapshot = await snapshotProvider(reading(releasedTables()), "instance", SEED);
  assert.deepEqual(await snapshotProvider(reading(releasedTables(), true), "instance", SEED), snapshot);

  const mappings = "released provider has other account mappings", sessions = "released provider has other sessions", grants = "released installation has other grants";
  const policy = change => tables => { const row = tables.controller_settings[1], value = JSON.parse(row.value_json.slice(5)); change(value); row.value_json = `text:${JSON.stringify(value)}`; };
  for (const [change, message] of [
    [tables => tables.schema_migrations.pop(), "released installation has another schema"],
    [tables => { tables.authentication_new = []; }, "provider database holds other provider tables"],
    [tables => { delete tables.authentication_totp_steps; }, "provider database holds other provider tables"],
    [tables => { tables.remote_principals[1].status = "text:revoked"; }, "released installation has other principals"],
    [tables => tables.authentication_provider_subjects.pop(), mappings],
    [tables => { tables.authentication_provider_subjects[1].status = "text:revoked"; }, mappings],
    [tables => { tables.authentication_provider_subjects[1].principal_id = `text:${SEED.agent.id}`; }, mappings],
    [tables => { const [a, b] = tables.authentication_ba_user; [a.email, b.email] = [b.email, a.email]; }, "released provider has other users"],
    [tables => { tables.authentication_ba_account[0].providerId = "text:other"; }, "released provider has other accounts"],
    [tables => { tables.authentication_ba_account[0].password = "null"; }, "released provider stores no password verifier"],
    [tables => { tables.authentication_ba_account[0].password = `text:${SEED.owner.password}`; }, "released provider stores no password verifier"],
    [tables => tables.authentication_account_policies.pop(), "released provider has other account policies"],
    [tables => tables.authentication_ba_session.pop(), sessions],
    [tables => { tables.authentication_ba_session[1].userId = tables.authentication_ba_session[0].userId; }, sessions],
    [tables => { tables.authentication_ba_session[1].token = "text:"; }, "released provider session has no token"],
    [tables => { tables.authentication_session_evidence[0].method = "text:password_totp"; }, "released provider has other session evidence"],
    [tables => { tables.authentication_session_issuance[0].state = "text:pending"; }, "released provider has other issued sessions"],
    [tables => tables.authentication_factor_budgets.push({ id: "text:x" }), "released provider has data of an unused feature"],
    [tables => tables.knowledge_projects.push({ id: "text:x" }), "released installation has another Knowledge project"],
    [tables => tables.projects.pop(), "released installation has another registration"],
    [tables => tables.knowledge_role_bindings.pop(), grants],
    [tables => { tables.knowledge_project_grants[1].permissions_json = "text:[\"knowledge:write\"]"; }, grants],
    [tables => tables.runtime_delegations.push({ id: "text:x" }), grants],
    [tables => { tables.principal_credentials[0].verifier_hash = HASH; }, "released installation has other credentials"],
    [tables => tables.principal_credentials.push({ ...tables.principal_credentials[0], id: "text:x" }), "released installation has other credentials"],
    [tables => tables.controller_settings.pop(), "released installation has no authentication policy"],
    [tables => { tables.controller_settings[1].value_json = "text:secret"; }, "released installation has another authentication mode"],
    [policy(value => { value.mode = "token"; }), "released installation has another authentication mode"],
    [policy(value => { value.token = null; }), "released installation stores another token"],
    [policy(value => { value.token.verifierHash = secret("f"); }), "released installation stores another token"],
  ]) await assert.rejects(snapshotProvider(reading(changed(releasedTables, change)), "instance", SEED), refusal(message));
});

test("the snapshot returns the sign-in time of each person in whatever order the rows are", async () => {
  const signedInAt = async (change, reversed) => (await snapshotProvider(reading(changed(releasedTables, change), reversed), "instance", SEED)).authenticatedAt;
  assert.deepEqual(await signedInAt(() => {}), SIGNED_IN_AT);
  assert.deepEqual(await signedInAt(() => {}, true), SIGNED_IN_AT);
  // One table at a time, so that a match by position fails whichever two tables it pairs.
  for (const name of ["remote_principals", "authentication_provider_subjects", "authentication_ba_user", "authentication_ba_account", "authentication_ba_session",
    "authentication_account_policies", "authentication_session_evidence", "authentication_session_issuance"]) {
    assert.deepEqual(await signedInAt(tables => { tables[name].reverse(); }), SIGNED_IN_AT);
  }
  // The times belong to the sessions, so they change sides with the stored values.
  assert.deepEqual(await signedInAt(tables => { const [a, b] = tables.authentication_session_evidence; [a.authenticated_at, b.authenticated_at] = [b.authenticated_at, a.authenticated_at]; }),
    { owner: SIGNED_IN_AT.human, human: SIGNED_IN_AT.owner });
});

test("a sign-in time that is missing, ambiguous or not canonical is refused without its text", async () => {
  const refused = (change, message) => assert.rejects(snapshotProvider(reading(changed(releasedTables, change)), "instance", SEED), refusal(message));
  const evidence = "released provider has other session evidence", time = "released provider session has no valid sign-in time";
  for (const change of [
    rows => rows.pop(), rows => rows.splice(0), rows => rows.push({ ...rows[0] }), rows => { rows[1] = { ...rows[0] }; },
    rows => { rows[1].subject = rows[0].subject; }, rows => { rows[1].session_id = rows[0].session_id; },
    rows => { [rows[0].session_id, rows[1].session_id] = [rows[1].session_id, rows[0].session_id]; },
  ]) await refused(tables => { change(tables.authentication_session_evidence); }, evidence);
  await refused(tables => { for (const row of tables.authentication_session_evidence) delete row.authenticated_at; }, time);
  for (const index of [0, 1]) for (const value of ["null", "text:", "text:secret", `integer:${SIGNED_IN_AT.owner}`, "bytes:ff", "text:2026-01-02T03:04:05Z", "text:2026-01-02T03:04:05.1Z",
    "text:2026-01-02 03:04:05.100Z", "text:2026-01-02T03:04:05.100+00:00", "text:2026-01-02T03:04:05.100Z ", "text:2026-13-02T03:04:05.100Z", "text:2026-02-30T03:04:05.100Z",
    "text:2026-01-02T24:00:00.000Z"]) await refused(tables => { tables.authentication_session_evidence[index].authenticated_at = value; }, time);
});

/** The printed answer of `upgrade plan` and the plan file, as far as the seed checks them. */
function planned() {
  const owner = { id: SEED.owner.id, status: "active" }, admin = { decision: "grant", accountId: owner.id };
  const table = (name, rows, revisionAdvances) => ({ table: name, rows, alreadyRevoked: 0, revokes: rows, revisionAdvances });
  const kind = (name, active) => ({ kind: name, active, revoked: 0, revokedWithoutTime: 0, revokes: active });
  const grantTables = [table("knowledge_project_grants", 2, false), table("knowledge_role_bindings", 1, true), table("runtime_delegations", 0, true),
    table("runtime_human_memberships", 1, true), table("remote_principal_project_grants", 0, false), table("remote_worker_project_grants", 0, false)];
  const review = { authentication: { policy: "keep", mode: "better-auth", tokenStored: true },
    authority: { owners: [owner], admin, grantTables, credentials: [kind("agent_token", 1), kind("owner_session", 1), kind("worker_token", 0)] },
    accounts: { conversion: "convert", owners: [owner], admin, ownerSessions: { active: 1, revoked: 0 } }, operator: { principal: "create" } };
  // As text, so that the answer and the file share no object.
  return JSON.parse(JSON.stringify({
    plan: { review, decisions: { authentication: {} }, acts: ["Another act.", "Kept unchanged: the authentication mode better-auth and the installation token."] },
    payload: { review, decisions: { authentication: {} }, acts: [{ kind: "another", payload: {} }, { kind: "revoke_old_grants", payload: { tables: grantTables.map(each => each.table) } },
      { kind: "revoke_credentials", payload: { kinds: ["agent_token", "owner_session", "worker_token"] } }, { kind: "grant_admin", payload: { accountId: owner.id } },
      { kind: "convert_owners", payload: { owners: [owner], admin: owner.id } }] },
  }));
}

test("the plan keeps the account mode and names exactly the seeded rights", () => {
  const verify = ({ plan, payload }) => verifyProviderPlan(plan, payload, SEED);
  assert.equal(verify(planned()), undefined);
  for (const broken of [{}, { plan: {}, payload: {} }, { ...planned(), payload: null }]) assert.throws(() => verify(broken), refusal("provider plan is unreadable"));

  const acts = "provider plan has other account acts";
  /** Changes the review in the answer and in the file alike, so that only its content is wrong. */
  const both = change => value => { change(value.plan.review); change(value.payload.review); };
  for (const [change, message] of [
    [({ payload }) => { payload.review.operator.principal = "keep"; }, "provider plan file holds another review"],
    [({ payload }) => { payload.decisions.authentication = { mode: "open" }; }, "provider plan holds an authentication decision"],
    [both(review => { review.authentication.policy = "convert"; }), "provider plan reviews another authentication policy"],
    [both(review => { review.authentication.tokenStored = false; }), "provider plan reviews another authentication policy"],
    [both(review => { review.authority.admin.accountId = SEED.human.id; }), "provider plan grants admin otherwise"],
    [both(review => { delete review.authority; }), "provider plan grants admin otherwise"],
    [both(review => { review.authority.owners.push({ id: SEED.human.id, status: "active" }); }), "provider plan reviews other owners"],
    [both(review => { review.authority.grantTables[3].revokes = 0; }), "provider plan revokes other grants"],
    [both(review => { review.authority.credentials[1].revokes = 0; }), "provider plan revokes other credentials"],
    [both(review => { review.accounts.ownerSessions.active = 2; }), "provider plan converts other owners"],
    [both(review => { review.operator.principal = "keep"; }), "provider plan creates no local operator"],
    [({ payload }) => { payload.acts.splice(1, 1); }, acts],
    [({ payload }) => { payload.acts[2].payload.kinds.pop(); }, acts],
    [({ payload }) => { payload.acts.push({ kind: "grant_admin", payload: { accountId: SEED.human.id } }); }, acts],
    [({ payload }) => { payload.acts[4].payload.admin = SEED.human.id; }, acts],
    [({ payload }) => { payload.acts.push({ kind: "convert_legacy_authentication", payload: {} }); }, "provider plan converts the authentication mode"],
    [({ plan }) => { plan.acts.pop(); }, "provider plan does not tell the operator what it keeps"],
  ]) {
    const value = planned();
    change(value);
    assert.throws(() => verify(value), refusal(message));
  }
});

test("the upgraded database keeps the provider data and ends every old right", async () => {
  const snapshot = await snapshotProvider(reading(releasedTables()), "instance", SEED), verify = (tables, reversed) => verifyProviderUpgrade(reading(tables, reversed), "instance", SEED, snapshot);
  assert.equal(await verify(upgradedTables()), undefined);
  assert.equal(await verify(upgradedTables(), true), undefined);

  const provider = "upgrade changed the provider data", policy = "upgrade changed the authentication policy", marker = "upgraded installation has no completed upgrade";
  const grants = "upgrade did not revoke the old grants exactly", credentials = "upgrade did not revoke the old credentials exactly", admin = "upgraded installation has other new grants";
  for (const [change, message] of [
    [tables => tables.schema_migrations.pop(), "upgraded installation has another schema"],
    [tables => tables.upgrade_marker.pop(), "upgraded installation has no upgrade marker"],
    [tables => { tables.upgrade_marker[0].state = "text:pending"; }, marker],
    [tables => { tables.upgrade_marker[0].changed_at = "text:now"; }, marker],
    [tables => { tables.authentication_ba_account[1].password = "text:other"; }, provider],
    [tables => { tables.authentication_provider_subjects[0].principal_id = "text:operator"; }, provider],
    [tables => tables.authentication_ba_session.pop(), provider],
    [tables => { for (const row of tables.authentication_ba_user) row.added = "null"; }, provider],
    [tables => { tables.controller_settings[1].updated_at = AT; }, policy],
    [tables => tables.controller_settings.pop(), policy],
    [tables => { tables.remote_principals[0].kind = "text:owner"; }, "upgraded installation has other principals"],
    [tables => tables.remote_principals.pop(), "upgraded installation has other principals"],
    [tables => { tables.owner_continuity[0].plan_hash = `text:${secret("f")}`; }, "upgrade recorded another owner conversion"],
    [tables => { tables.owner_continuity_members[0].principal_id = `text:${SEED.human.id}`; }, "upgrade converted other owners"],
    [tables => tables.account_grants.pop(), admin],
    [tables => tables.account_grants.push({ ...tables.account_grants[0], account_id: `text:${SEED.human.id}` }), admin],
    [tables => { tables.knowledge_project_grants[1].revoked_at = "null"; }, grants],
    [tables => { tables.knowledge_role_bindings[0].revision = "integer:1"; }, grants],
    [tables => { tables.runtime_human_memberships[0].updated_at = PASSED; }, grants],
    [tables => tables.knowledge_project_grants.pop(), grants],
    [tables => { Object.assign(tables.principal_credentials[1], { status: "text:active", revoked_at: "null" }); }, credentials],
    [tables => { tables.principal_credentials[0].revoked_at = PASSED; }, credentials],
  ]) await assert.rejects(verify(changed(upgradedTables, change)), refusal(message));
});
