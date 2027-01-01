// One synthetic 0.2.0 installation in account mode, written by the installed release and its released provider alone, and
// what must hold of it before and after the candidate's upgrade. The accounts, the addresses and the passwords are
// invented here. Every failure is fixed text and never holds an identifier, a credential or a stored value.
import { createHash, randomBytes } from "node:crypto";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { check } from "./package-archive-compare.mjs";
import { CANDIDATE_SCHEMA, FENCED_SCHEMA } from "./package-cutover-manifest.mjs";
import { observe, rowsOf } from "./package-cutover-rows.mjs";
import { client, createRepository, released } from "./package-cutover-seed.mjs";

const BASELINE = "0.2.0", ORIGIN = "https://controller.test", MODE = "better-auth";
/** Only configured, as in the other seeds. No server of the project is ever started. */
const PROJECT_PORT = 21_873;
const UUID = "[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}", ID = new RegExp(`^${UUID}$`);
/** The two kinds of credential the release issues here. The first group is the stored identifier. */
const IDENTITY = new RegExp(`^wts_(${UUID})_[0-9a-f]{64}$`), INSTALLATION = new RegExp(`^wsi_(${UUID})_[0-9a-f]{64}$`);
const INSTANT = /^text:\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/, COUNT = /^integer:[0-9]{1,15}$/;
const AGENT_PERMISSIONS = ["knowledge:read"], HUMAN_PERMISSIONS = ["knowledge:read", "knowledge:write"], RUNTIME_PERMISSIONS = ["projects:read"];

/** The provider tables that the seed and two password sign-ins fill. */
const FILLED_TABLES = ["authentication_provider_subjects", "authentication_ba_user", "authentication_ba_account", "authentication_ba_session",
  "authentication_account_policies", "authentication_session_evidence", "authentication_session_issuance"];
/** The provider tables that only a second factor, a passkey or a password reset fills. */
const EMPTY_TABLES = ["authentication_ba_verification", "authentication_ba_two_factor", "authentication_ba_passkey", "authentication_totp_steps",
  "authentication_passkey_trust", "authentication_passkey_staged", "authentication_factor_contexts", "authentication_factor_budgets", "authentication_factor_receipts"];
const PROVIDER_TABLES = [...FILLED_TABLES, ...EMPTY_TABLES].sort();
/** The old grant tables in the order of the reset, and those whose revision it advances. */
const GRANT_TABLES = ["knowledge_project_grants", "knowledge_role_bindings", "runtime_delegations", "runtime_human_memberships",
  "remote_principal_project_grants", "remote_worker_project_grants"];
const REVISED_TABLES = new Set(["knowledge_role_bindings", "runtime_delegations", "runtime_human_memberships"]);
/** The rows the seed leaves in them. */
const GRANT_ROWS = { knowledge_project_grants: 2, knowledge_role_bindings: 1, runtime_human_memberships: 1 };
const CREDENTIAL_KINDS = ["agent_token", "owner_session", "worker_token"];

const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
const identifier = (value, problem) => { check(typeof value === "string" && ID.test(value), problem); return value; };
const credential = (value, shape, problem) => { check(typeof value === "string" && shape.test(value), problem); return value; };

/** An account nobody has. The password travels in a private input file only. */
const account = (id, name) => ({ id, email: `provider-${name}@example.test`, password: randomBytes(24).toString("base64url") });

/**
 * Fills the new `instance` with the installed 0.2.0 and leaves it stopped in account mode: the enrolled owner, a second
 * enrolled person with one Knowledge and one runtime membership, an agent with a grant and a token, and a stored
 * installation token that this mode no longer accepts. `releasedEntry` is the installed module of the released provider.
 * The returned values are secrets of this installation. Unit tests alone replace `repository`.
 */
export async function seedProvider(ctx, instance, releasedEntry, { repository = createRepository } = {}) {
  const inside = typeof releasedEntry === "string" && isAbsolute(releasedEntry) ? relative(ctx.root, releasedEntry) : "";
  check(inside !== "" && inside !== ".." && !inside.startsWith("../"), "provider seed entry is outside the private root");
  const area = join(ctx.root, "provider-seed");
  try { await mkdir(area, { mode: 0o700 }); } catch { throw new Error("archive: provider seed directory could not be created"); }
  try { return await seed(ctx, instance, releasedEntry, area, repository); }
  finally { await rm(area, { recursive: true, force: true }).catch(() => { throw new Error("archive: provider seed input could not be removed"); }); }
}

async function seed(ctx, instance, releasedEntry, area, repository) {
  const cli = released(ctx, BASELINE, instance);
  let inputs = 0;
  /** One command of the protected provider maintenance, which reads its input from a private file. */
  const provider = async (step, args, input) => {
    const file = join(area, `${inputs += 1}.json`);
    try { await writeFile(file, JSON.stringify(input), { mode: 0o600, flag: "wx" }); } catch { throw new Error("archive: provider seed input could not be written"); }
    return cli.json(`provider ${step}`, ["auth", "provider", ...args, "--input-file", file]);
  };

  const session = await cli.json("provider owner bootstrap", ["identity", "bootstrap-owner"]);
  const ownerToken = credential(session?.token, IDENTITY, "provider seed has no owner session"), asOwner = { WORKTREE_CONTROL_OWNER_TOKEN: ownerToken };
  const owner = account(identifier(session.principalId, "provider seed has no owner"), "owner");
  const agentId = identifier((await cli.json("provider agent creation", ["identity", "create-agent"], asOwner))?.principal?.id, "provider seed has no agent");
  const agentToken = credential((await cli.json("provider agent token", ["identity", "issue-agent-token", "--principal-id", agentId, "--label", "provider"], asOwner))?.token,
    IDENTITY, "provider seed has no agent token");
  const knowledgeId = identifier((await cli.json("provider project creation", ["identity", "create-knowledge-project", "--name", "Synthetic provider"], asOwner))?.project?.id,
    "provider seed has no Knowledge project");
  await cli.run("provider agent grant", ["identity", "grant-knowledge", "--principal-id", agentId, "--project-id", knowledgeId, "--permissions", AGENT_PERMISSIONS.join(",")], asOwner);
  // The service start refuses to issue a first token, so the installation gets one while it is stopped.
  const installationToken = credential((await cli.json("provider installation token", ["auth", "token", "generate"]))?.token, INSTALLATION, "provider seed has no installation token");

  // A registration needs the served API, which the installation token opens only before the mode changes.
  const directory = await repository(instance.home, "provider");
  const runtimeId = await ctx.serve(BASELINE, instance, [], async ({ url }) => {
    const answer = await client(url, installationToken)("provider registration", "POST", "/api/projects", 201,
      { name: "synthetic-provider", repositoryPath: directory, port: PROJECT_PORT, launchPreset: "node" });
    return identifier(answer?.project?.id, "provider seed has no registration");
  });

  same(await provider("configuration", ["configure"], { module: releasedEntry, origin: ORIGIN, signingSecret: { kind: "generate" } }),
    { configured: true, configurationRestartRequired: false }, "provider seed was not configured");
  const { principal } = await cli.json("provider human creation", ["auth", "provider", "human", "create"]) ?? {};
  check(principal?.kind === "human" && principal.status === "active", "provider seed has no second person");
  const human = account(identifier(principal.id, "provider seed has no second person"), "human");
  for (const [step, command, kind, id, role, permissions] of [
    ["knowledge membership", "knowledge-access", "knowledge-project", knowledgeId, "operator", HUMAN_PERMISSIONS],
    ["runtime membership", "runtime-access", "runtime-project", runtimeId, "reader", RUNTIME_PERMISSIONS],
  ]) {
    const scope = { kind, id }, saved = await provider(step, [command, "set"], { principalId: human.id, scope, expectedRevision: 0, role, permissions });
    check(saved?.principalId === human.id && isDeepStrictEqual(saved.scope, scope) && saved.role === role && saved.revision === 1 && saved.revokedAt === null,
      `provider seed ${step} was not stored`);
  }
  for (const [name, { id, email, password }] of [["owner", owner], ["human", human]]) {
    same(await provider(`${name} enrollment`, ["enroll", "--principal-id", id], { email, name: `Synthetic ${name}`, password }),
      { principalId: id, enrolled: true }, `provider seed ${name} was not enrolled`);
  }
  // The release loads the provider here and refuses the mode without an enrolled owner.
  check((await cli.json("provider mode selection", ["auth", "mode", "set", MODE]))?.configuredMode === MODE, "provider seed did not select the account mode");
  return { owner, human, agent: { id: agentId, token: agentToken }, ownerToken, installationToken };
}

const sha256 = value => createHash("sha256").update(value).digest("hex");
const text = value => `text:${value}`, integer = value => `integer:${value}`;
const pick = (row, keys) => Object.fromEntries(keys.map(key => [key, row[key]]));
/** The rows in an order of their own, because a table gives no promise about its order. */
const ordered = rows => rows.map(row => [JSON.stringify(Object.entries(row).sort(([a], [b]) => a < b ? -1 : 1)), row])
  .sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0).map(([, row]) => row);
/** Whether the rows are exactly the expected ones in the columns that the expected rows name. */
function sameRows(rows, expected, problem) {
  const keys = Object.keys(expected[0] ?? {});
  check(rows.length === expected.length, problem);
  same(ordered(rows.map(row => pick(row, keys))), ordered(expected), problem);
}

function checkSchema(observed, schema, problem) {
  const versions = rowsOf(observed, "schema_migrations").map(({ version }) => COUNT.test(version) ? Number(version.slice("integer:".length)) : NaN);
  check(versions.length === schema && Math.max(...versions) === schema, problem);
}
/** Every provider table with its columns and rows. Another table of that family would be one that nobody compares. */
function providerData(observed) {
  const tables = observed.tables.filter(({ name }) => name.startsWith("authentication_"));
  same(tables.map(({ name }) => name).sort(), PROVIDER_TABLES, "provider database holds other provider tables");
  return Object.fromEntries(tables.map(({ name, columns }) => [name, { columns, rows: ordered(rowsOf(observed, name)) }]));
}
const grantData = observed => Object.fromEntries(GRANT_TABLES.map(table => [table, ordered(rowsOf(observed, table))]));
const policyData = observed => rowsOf(observed, "controller_settings").filter(({ key }) => key === text("authentication"));
/** The one row of a table that must hold one. */
function only(observed, table, problem) {
  const rows = rowsOf(observed, table);
  check(rows.length === 1, problem);
  return rows[0];
}

/** A stored instant as epoch milliseconds. It must be the exact text that the release accepts, so a day no month has is refused. */
function millisecondsOf(value, problem) {
  check(INSTANT.test(value), problem);
  const stored = value.slice("text:".length), time = Date.parse(stored);
  check(Number.isFinite(time) && new Date(time).toISOString() === stored, problem);
  return time;
}

/**
 * What the release wrote about the two people and their sessions, each row tied to its person and not only counted.
 * Returns when each of them signed in, as the evidence of their one password session records it.
 */
function checkReleasedAccounts(observed, { owner, human }) {
  const people = [owner, human], subjects = rowsOf(observed, "authentication_provider_subjects");
  sameRows(subjects, people.map(({ id }) => ({ principal_id: text(id), provider_id: text(MODE), status: text("active"), revoked_at: "null" })), "released provider has other account mappings");
  const subjectOf = ({ id }) => subjects.find(row => row.principal_id === text(id)).subject;
  sameRows(rowsOf(observed, "authentication_ba_user"), people.map(each => ({ id: subjectOf(each), email: text(each.email) })), "released provider has other users");

  const accounts = rowsOf(observed, "authentication_ba_account");
  sameRows(accounts, people.map(each => ({ userId: subjectOf(each), accountId: subjectOf(each), providerId: text("credential") })), "released provider has other accounts");
  check(accounts.every(({ password }) => password.startsWith("text:") && password.length > "text:".length && !people.some(each => password.includes(each.password))),
    "released provider stores no password verifier");
  // The release writes a policy at the first sign-in, so these rows also show that both people have signed in.
  sameRows(rowsOf(observed, "authentication_account_policies"), people.map(each => ({ provider_id: text(MODE), subject: subjectOf(each), generation: integer(1),
    policy_revision: integer(1), totp_selected: integer(0), passkey_selected: integer(0) })), "released provider has other account policies");

  const sessions = rowsOf(observed, "authentication_ba_session"), evidence = rowsOf(observed, "authentication_session_evidence");
  sameRows(sessions, people.map(each => ({ userId: subjectOf(each) })), "released provider has other sessions");
  check(sessions.every(({ token }) => token.startsWith("text:") && token.length > "text:".length), "released provider session has no token");
  sameRows(evidence, sessions.map(({ id, userId }) => ({ session_id: id, subject: userId, provider_id: text(MODE), method: text("password"), generation: integer(1),
    policy_revision: integer(1), credential: "null" })), "released provider has other session evidence");
  sameRows(rowsOf(observed, "authentication_session_issuance"), evidence.map(({ session_id, original_deadline }) => ({ session_id, original_deadline, state: text("may_publish") })),
    "released provider has other issued sessions");
  check(EMPTY_TABLES.every(table => rowsOf(observed, table).length === 0), "released provider has data of an unused feature");

  /** Found through the person's subject, because the order of the rows says nothing about whose they are. */
  const signedInAt = person => {
    const own = evidence.filter(({ subject }) => subject === subjectOf(person));
    check(own.length === 1, "released provider has no single session of a person");
    return millisecondsOf(own[0].authenticated_at, "released provider session has no valid sign-in time");
  };
  return Object.freeze({ owner: signedInAt(owner), human: signedInAt(human) });
}

function checkReleasedRights(observed, { owner, human, agent, ownerToken, installationToken }) {
  const project = only(observed, "knowledge_projects", "released installation has another Knowledge project").id;
  const registration = only(observed, "projects", "released installation has another registration").id;
  const permissions = list => text(JSON.stringify(list)), active = { revoked_at: "null" };
  const grants = {
    knowledge_project_grants: [{ principal_id: text(human.id), project_id: project, permissions_json: permissions(HUMAN_PERMISSIONS), ...active },
      { principal_id: text(agent.id), project_id: project, permissions_json: permissions(AGENT_PERMISSIONS), ...active }],
    knowledge_role_bindings: [{ principal_id: text(human.id), project_id: project, role: text("operator"), revision: integer(1), ...active }],
    runtime_human_memberships: [{ principal_id: text(human.id), project_id: registration, scope_kind: text("runtime-project"), role: text("reader"),
      permissions_json: permissions(RUNTIME_PERMISSIONS), revision: integer(1), ...active }],
  };
  for (const table of GRANT_TABLES) sameRows(rowsOf(observed, table), grants[table] ?? [], "released installation has other grants");

  sameRows(rowsOf(observed, "principal_credentials"), [[owner.id, "owner_session", ownerToken], [agent.id, "agent_token", agent.token]].map(([id, kind, token]) => ({
    id: text(IDENTITY.exec(token)?.[1]), principal_id: text(id), kind: text(kind), verifier_hash: text(sha256(token)), status: text("active"), ...active })),
  "released installation has other credentials");

  const policies = policyData(observed);
  check(policies.length === 1, "released installation has no authentication policy");
  let policy = null;
  try { policy = JSON.parse(policies[0].value_json.slice("text:".length)); } catch { /* Refused below, without its text. */ }
  check(policy?.mode === MODE, "released installation has another authentication mode");
  check(policy.token?.id === INSTALLATION.exec(installationToken)?.[1] && policy.token.verifierHash === sha256(installationToken), "released installation stores another token");
}

const principals = ({ owner, human, agent }, ownerKind) => [[owner.id, ownerKind], [human.id, "human"], [agent.id, "agent"], ["installation", "installation"]]
  .map(([id, kind]) => ({ id: text(id), kind: text(kind), status: text("active") }));

/**
 * Checks the stopped 0.2.0 after both people have signed in once, and returns what the upgrade may not touch or must
 * revoke. It holds verifiers and session tokens and is never reported. `verifyProviderUpgrade` alone reads it, except for
 * `authenticatedAt`, the sign-in times of `owner` and `human` in epoch milliseconds, which the kept sessions must still show.
 */
export async function snapshotProvider(ctx, instance, seed) {
  const observed = await ctx.read(instance, observe);
  checkSchema(observed, FENCED_SCHEMA, "released installation has another schema");
  const provider = providerData(observed);
  sameRows(rowsOf(observed, "remote_principals"), principals(seed, "owner"), "released installation has other principals");
  const authenticatedAt = checkReleasedAccounts(observed, seed);
  checkReleasedRights(observed, seed);
  return Object.freeze({ authenticatedAt, provider, grants: grantData(observed), credentials: ordered(rowsOf(observed, "principal_credentials")), policy: policyData(observed) });
}

/** What the operator approves: account mode stays, the owner becomes a person with the one admin grant, and every old right ends. */
export function verifyProviderPlan(plan, payload, { owner }) {
  check(plan?.review && payload?.review && Array.isArray(plan.acts) && Array.isArray(payload.acts), "provider plan is unreadable");
  same(payload.review, plan.review, "provider plan file holds another review");
  same([plan.decisions?.authentication, payload.decisions?.authentication], [{}, {}], "provider plan holds an authentication decision");
  const { authentication, authority, accounts, operator } = plan.review, owners = [{ id: owner.id, status: "active" }], admin = { decision: "grant", accountId: owner.id };
  same(authentication, { policy: "keep", mode: MODE, tokenStored: true }, "provider plan reviews another authentication policy");
  same(authority?.admin, admin, "provider plan grants admin otherwise");
  same(authority.owners, owners, "provider plan reviews other owners");
  same(authority.grantTables, GRANT_TABLES.map(table => ({ table, rows: GRANT_ROWS[table] ?? 0, alreadyRevoked: 0, revokes: GRANT_ROWS[table] ?? 0, revisionAdvances: REVISED_TABLES.has(table) })),
    "provider plan revokes other grants");
  same(authority.credentials, CREDENTIAL_KINDS.map(kind => { const active = kind === "worker_token" ? 0 : 1; return { kind, active, revoked: 0, revokedWithoutTime: 0, revokes: active }; }),
    "provider plan revokes other credentials");
  same(accounts, { conversion: "convert", owners, admin, ownerSessions: { active: 1, revoked: 0 } }, "provider plan converts other owners");
  same(operator, { principal: "create" }, "provider plan creates no local operator");

  // The acts are what apply executes. The review above only describes them.
  for (const [kind, expected] of [["revoke_old_grants", { tables: GRANT_TABLES }], ["revoke_credentials", { kinds: CREDENTIAL_KINDS }],
    ["grant_admin", { accountId: owner.id }], ["convert_owners", { owners, admin: owner.id }]]) {
    same(payload.acts.filter(act => act?.kind === kind).map(act => act.payload), [expected], "provider plan has other account acts");
  }
  check(!payload.acts.some(act => act?.kind === "convert_legacy_authentication"), "provider plan converts the authentication mode");
  check(plan.acts.filter(line => line === `Kept unchanged: the authentication mode ${MODE} and the installation token.`).length === 1, "provider plan does not tell the operator what it keeps");
}

/**
 * Checks the stopped and upgraded database before the candidate's first start, against the snapshot: the provider's data,
 * the mappings and the policy are the same rows, the owner is a person with the only grant, and every old right and
 * credential is revoked at the instant of this upgrade. The provider's configuration file is not looked at here.
 */
export async function verifyProviderUpgrade(ctx, instance, seed, snapshot) {
  const observed = await ctx.read(instance, observe), owner = text(seed.owner.id);
  checkSchema(observed, CANDIDATE_SCHEMA, "upgraded installation has another schema");
  const { state, changed_at: at, plan_hash } = only(observed, "upgrade_marker", "upgraded installation has no upgrade marker");
  check(state === text("complete") && INSTANT.test(at), "upgraded installation has no completed upgrade");

  same(providerData(observed), snapshot.provider, "upgrade changed the provider data");
  same(policyData(observed), snapshot.policy, "upgrade changed the authentication policy");
  sameRows(rowsOf(observed, "remote_principals"), [...principals(seed, "human"), { id: text("operator"), kind: text("operator"), status: text("active") }],
    "upgraded installation has other principals");
  sameRows(rowsOf(observed, "owner_continuity"), [{ origin: text("upgrade"), owners: integer(1), identity: owner, plan_hash, recorded_at: at }], "upgrade recorded another owner conversion");
  sameRows(rowsOf(observed, "owner_continuity_members"), [{ principal_id: owner, source_status: text("active") }], "upgrade converted other owners");
  sameRows(rowsOf(observed, "account_grants"), [{ account_id: owner, role: text("admin"), scope_kind: text("installation"), project_id: "null", granted_at: at }],
    "upgraded installation has other new grants");

  const grants = Object.fromEntries(GRANT_TABLES.map(table => [table, ordered(snapshot.grants[table].map(row => ({ ...row, revoked_at: at,
    ...(REVISED_TABLES.has(table) ? { revision: integer(Number(row.revision.slice("integer:".length)) + 1), updated_at: at } : {}) })))]));
  same(grantData(observed), grants, "upgrade did not revoke the old grants exactly");
  same(ordered(rowsOf(observed, "principal_credentials")), ordered(snapshot.credentials.map(row => ({ ...row, status: text("revoked"), revoked_at: at }))),
    "upgrade did not revoke the old credentials exactly");
}
