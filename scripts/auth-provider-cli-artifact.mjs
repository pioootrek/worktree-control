import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { setTimeout as pause } from "node:timers/promises";

// Finite, private proof artifact only. Nothing is installed into the service or Community dist.
const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const temporary = mkdtempSync(join(tmpdir(), "provider-emitted-cli-"));
const emitted = join(temporary, `emitted-${randomUUID()}`);
const children = new Set();
const sentinel = "fixture-sensitive-cli-password-123";
function start(args, input, env = process.env) {
  const child = spawn(process.execPath, args, { cwd: root, env, stdio: ["pipe", "pipe", "pipe"] });
  children.add(child);
  let stdout = "", stderr = "";
  child.stdout.on("data", bytes => { stdout += bytes; if (stdout.length > 65536) child.kill("SIGKILL"); });
  child.stderr.on("data", bytes => { stderr += bytes; if (stderr.length > 65536) child.kill("SIGKILL"); });
  const done = new Promise((accept, reject) => { child.once("error", reject); child.once("close", (code, signal) => { children.delete(child); accept({ code, signal, stdout, stderr }); }); });
  child.stdin.on("error", () => {}); child.stdin.end(input === undefined ? undefined : JSON.stringify(input));
  assert(!child.spawnargs.some(value => value.includes(sentinel)));
  return { child, done, output: () => ({ stdout, stderr }) };
}
async function finish(run, timeoutMs = 15000) {
  let timeout;
  try { return await Promise.race([run.done, new Promise((_, reject) => { timeout = setTimeout(() => { run.child.kill("SIGKILL"); reject(new Error("Finite emitted CLI verification timed out.")); }, timeoutMs); })]); }
  finally { clearTimeout(timeout); }
}
async function cli(directory, args, input, expectedCode = 0) {
  const result = await finish(start(["dist/cli/index.js", "auth", "provider", ...args, "--data-dir", join(directory, "data"), "--state-dir", join(directory, "state")], input));
  // Checked before any message quotes the output, so a failing assertion never prints the sentinel.
  assert(!`${result.stdout}${result.stderr}`.includes(sentinel));
  assert.equal(result.code, expectedCode, `emitted CLI result: ${result.stderr}`);
  if (expectedCode === 0 && args[0] === "configure") assert.equal(result.stderr.trim(), '{"event":"authentication.provider_configuration_written"}');
  return JSON.parse(expectedCode === 0 ? result.stdout : result.stderr);
}
/**
 * One emitted `auth mode` or `account` command of the same installation, offline under the controller lock. The
 * account commands print their result on stdout and a refusal as `{"error":...}` on the last stderr line.
 */
async function control(directory, args, expectedCode = 0) {
  const result = await finish(start(["dist/cli/index.js", ...args, "--data-dir", join(directory, "data"), "--state-dir", join(directory, "state")]));
  assert(!`${result.stdout}${result.stderr}`.includes(sentinel));
  assert.equal(result.code, expectedCode, `emitted CLI result: ${args.slice(0, 2).join(" ")}`);
  if (expectedCode !== 0) return JSON.parse(result.stderr.trim().split("\n").at(-1));
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
}
/**
 * One emitted `account enroll|recover ACCOUNT_ID --input-stdin` (D3-1d) of the same installation, offline under the
 * controller lock. The account is named only by the argument; the JSON object goes on standard input only, never in
 * an argument (`start` asserts that). Its answer is exactly the receipt `{accountId, revision}` of this account, with
 * a revision of 32 lowercase hex digits, on stdout; a refusal is `{"error":...}` on the last stderr line, with nothing
 * on stdout. The output is checked for the sentinel before anything quotes or parses it.
 */
async function credential(directory, verb, accountId, input, expectedCode = 0) {
  const result = await finish(start(["dist/cli/index.js", "account", verb, accountId, "--input-stdin",
    "--data-dir", join(directory, "data"), "--state-dir", join(directory, "state")], input));
  assert(!`${result.stdout}${result.stderr}`.includes(sentinel), `account ${verb} never echoes its input`);
  assert.equal(result.code, expectedCode, `emitted CLI result: account ${verb}`);
  if (expectedCode !== 0) {
    assert.equal(result.stdout, "", `a refused account ${verb} prints no receipt`);
    return JSON.parse(result.stderr.trim().split("\n").at(-1));
  }
  const receipt = JSON.parse(result.stdout);
  assert.deepEqual(Reflect.ownKeys(receipt).sort(), ["accountId", "revision"], `account ${verb} prints exactly its receipt`);
  assert.equal(receipt.accountId, accountId); assert.match(receipt.revision, REVISION_HEX);
  return receipt;
}
/**
 * D3-1a: the provider no longer creates, lists or disables principals. The installation selects better-auth with zero
 * accounts once the production provider is configured, and the local operator creates each account with
 * `account create` (no implicit admin). `account.*` answers only in better-auth mode.
 */
async function createHuman(directory) {
  const created = await control(directory, ["account", "create", "human"]);
  assert.deepEqual(created, { account: { accountId: created.account.accountId, kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false } });
  return created.account.accountId;
}
/** A role mutation's refusal as the emitted CLI prints it: effect not_started, nothing to retry. */
const mutationRefusal = (reason, category, status) => ({ error: { category, status, reason, retry: "none", effect: "not_started" } });
const revisionConflict = mutationRefusal("role_revision_conflict", "conflict", 409);
/** A role change as every role mutation releases it. */
const roleChange = (projectId, accountId, role, granted, changed, revision) => ({ projectId, accountId, role, granted, changed, revision });
const REVISION_HEX = /^[0-9a-f]{32}$/;
/** Every credential variable the emitted CLI reads, under the current and the deprecated product prefix. */
const CREDENTIAL_VARIABLE = /^WORKTREE_(CONTROL|SWITCHER)_(OWNER_|KNOWLEDGE_)?TOKEN$/;
/** The refusal of the removed `identity` command (D3-3b), whatever its action, on stderr. */
const IDENTITY_REMOVED = "The identity command was removed. Use projects create --name NAME for a project, and the account, role and admin-role commands for accounts and roles.";
/**
 * One emitted `identity` command of the same installation, which D3-3b removed with its last action,
 * create-knowledge-project. The installation token is presented only in the child's environment (never an argument,
 * never printed), with every inherited credential variable removed, to show that no credential revives the command:
 * it is refused before any path, lock or store with exit 1, the removal on stderr and nothing on stdout.
 */
async function removedIdentity(directory, args, installationToken) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !CREDENTIAL_VARIABLE.test(name)));
  const run = start(["dist/cli/index.js", "identity", ...args, "--data-dir", join(directory, "data"), "--state-dir", join(directory, "state")],
    undefined, { ...env, WORKTREE_CONTROL_TOKEN: installationToken });
  assert(!run.child.spawnargs.some(value => value.includes(installationToken)));
  const result = await finish(run);
  assert(!`${result.stdout}${result.stderr}`.includes(installationToken));
  assert(!`${result.stdout}${result.stderr}`.includes(sentinel));
  assert.equal(result.code, 1, `emitted CLI result: identity ${args[0]} is removed`);
  assert.equal(result.stdout, ""); assert.equal(result.stderr.trim(), IDENTITY_REMOVED);
}
try {
  mkdirSync(emitted, { recursive: true, mode: 0o700 });
  symlinkSync(join(root, "packages/auth-provider-better-auth-proof/node_modules"), join(emitted, "node_modules"), "dir");
  const build = await finish(start(["node_modules/tsup/dist/cli-default.js", "packages/auth-provider-better-auth-proof/src/index.ts",
    "--format", "esm", "--platform", "node", "--target", "node22", "--out-dir", emitted,
    "--external", "better-auth", "--external", "@better-auth/core", "--external", "kysely", "--external", "@better-auth/passkey", "--external", "@better-auth/utils"]));
  assert.equal(build.code, 0, build.stderr);
  const entry = join(emitted, "index.js");
  assert(existsSync(entry));
  const installation = join(temporary, "healthy"); mkdirSync(installation, { mode: 0o700 });
  const configInput = { module: entry, origin: "https://controller.test", signingSecret: { kind: "generate" } };
  await cli(installation, ["configure", "--input-stdin"], configInput);
  const configuration = join(installation, "data/authentication-provider.json"), material = readFileSync(configuration);
  // The retired provider principal administration is refused as an unknown action before any data is read.
  for (const args of [["owner", "create"], ["human", "create"], ["human", "list", "--limit", "1"], ["human", "disable", "--principal-id", "missing"]]) {
    assert.equal((await cli(installation, args, undefined, 1)).code, "invalid_input", `provider ${args.slice(0, 2).join(" ")} is retired`);
  }
  assert.equal((await control(installation, ["account", "list"], 1)).error.reason, "accounts_not_enabled");
  // A fresh installation starts in token mode. D3-3b removed the `identity` command with its last action,
  // create-knowledge-project: even the installation token (held only in memory for that one child) does not revive it,
  // and it creates nothing. The supported Knowledge project writer is the operator's `projects create` without a
  // repository (project.create, installation permission projects:create), offline under the controller lock with no
  // credential (the security fence refuses raw SQLite writes). The project is created before better-auth is selected.
  const installationToken = (await control(installation, ["auth", "token", "generate"])).token;
  assert(typeof installationToken === "string" && installationToken.length > 0);
  await removedIdentity(installation, ["create-knowledge-project", "--name", "Human knowledge"], installationToken);
  assert.deepEqual(await control(installation, ["projects", "list"]), { items: [], nextCursor: null }, "The removed identity command created no project.");
  const createdProject = await control(installation, ["projects", "create", "--name", "Human knowledge"]);
  const knowledgeProject = createdProject.project;
  assert(typeof knowledgeProject?.projectId === "string" && knowledgeProject.projectId.length > 0);
  assert.deepEqual(createdProject, { project: { projectId: knowledgeProject.projectId, name: "Human knowledge", status: "active", revision: 1 }, registration: null },
    "projects create without a repository answers one project and no registration.");
  assert.deepEqual(await control(installation, ["projects", "list"]),
    { items: [{ projectId: knowledgeProject.projectId, name: "Human knowledge", status: "active", registrations: [], registrationsTruncated: false }], nextCursor: null },
    "The operator sees the one project, with no registration.");
  await control(installation, ["auth", "mode", "set", "better-auth"]);
  assert.deepEqual(await control(installation, ["account", "list"]), { items: [], nextCursor: null }, "better-auth is selected with zero accounts.");
  const principalId = await createHuman(installation);
  const enroll = { email: "first-human@fixture.invalid", name: "First human", password: sentinel };
  // D3-1d retired auth provider enroll and recover: refused as unknown actions with no alias, even with a valid
  // principal and input on stdin, and nothing is enrolled.
  for (const [action, input] of [["enroll", enroll], ["recover", { newPassword: sentinel }]]) {
    assert.equal((await cli(installation, [action, "--principal-id", principalId, "--input-stdin"], input, 1)).code, "invalid_input", `provider ${action} is retired`);
  }
  // The account is named only by the argument: an object that names it too is refused before anything is written.
  const named = await credential(installation, "enroll", principalId, { ...enroll, accountId: principalId }, 1);
  assert.deepEqual([named.error.category, named.error.reason], ["invalid_request", "invalid_input"]);
  assert.equal((await control(installation, ["account", "get", principalId])).account.enrollment, "absent", "No refused form enrolled the account.");
  // The supported forms: account enroll and account recover, strict JSON on standard input, each answering its receipt.
  const enrolledFirst = await credential(installation, "enroll", principalId, enroll);
  const recoveredFirst = await credential(installation, "recover", principalId, { newPassword: sentinel });
  assert.notEqual(recoveredFirst.revision, enrolledFirst.revision, "Each administration change has its own revision.");
  assert.equal((await control(installation, ["account", "get", principalId])).account.enrollment, "active");
  // Compared without quoting: the configuration holds the signing secret.
  assert(readFileSync(configuration).equals(material), "Account enrollment and recovery leave the provider configuration unchanged.");
  const status = await cli(installation, ["status", "--principal-id", principalId]);
  assert.equal(status.principal.enrollment, "active"); assert.equal(status.maintenance, "not_loaded");
  assert.equal(status.productionAccountModeAvailable, false);
  assert(!existsSync(join(installation, "state/admin.sock")));
  assert(!existsSync(join(installation, "state/controller.lock")));
  assert(!existsSync(join(installation, "data/state.sqlite3.owner.lock")));
  // Real emitted account and role commands, offline under both owners (the controller and database locks). D3-1b
  // retired the provider knowledge-access and runtime-access administration: project roles come only from role.grant,
  // a compare-and-set on the project's role revision (0 while its set never changed since schema step 58).
  const human = { id: await createHuman(installation) }; assert.notEqual(human.id, principalId);
  const fresh = (await control(installation, ["account", "get", human.id])).account;
  assert.deepEqual([fresh.roles, fresh.adminRevision], [{ installation: [], projects: [] }, "0"], "No implicit admin.");
  const projectId = knowledgeProject.projectId, emptyRoles = { projectId, revision: "0", items: [], nextCursor: null };
  assert.deepEqual(await control(installation, ["role", "list", projectId]), emptyRoles, "A project whose roles never changed reads revision 0.");
  // The retired provider access commands are refused as unknown actions before any input or data is read; nothing is written.
  const access = { principalId: human.id, scope: { kind: "knowledge-project", id: projectId }, role: "reader", permissions: ["knowledge:read"], expectedRevision: 0 };
  for (const [args, input] of [[["knowledge-access", "list", "--principal-id", human.id]], [["knowledge-access", "set", "--input-stdin"], access],
    [["knowledge-access", "revoke", "--input-stdin"], { principalId: human.id, scope: access.scope, expectedRevision: 0 }],
    [["runtime-access", "list", "--principal-id", human.id]], [["runtime-access", "set", "--input-stdin"], {}], [["runtime-access", "revoke", "--input-stdin"], {}]]) {
    assert.equal((await cli(installation, args, input, 1)).code, "invalid_input", `provider ${args.slice(0, 2).join(" ")} is retired`);
  }
  assert.deepEqual(await control(installation, ["role", "list", projectId]), emptyRoles, "The retired access commands wrote no role.");
  assert.deepEqual((await control(installation, ["account", "get", human.id])).account.roles, { installation: [], projects: [] });
  const granted = await control(installation, ["role", "grant", projectId, human.id, "reader", "--expected-revision", "0"]);
  assert.match(granted.revision, REVISION_HEX); assert.deepEqual(granted, roleChange(projectId, human.id, "reader", true, true, granted.revision));
  assert.deepEqual(await control(installation, ["role", "grant", projectId, human.id, "reader", "--expected-revision", "0"], 1), revisionConflict, "A grant decided on a stale revision is refused.");
  const member = { accountId: human.id, kind: "human", status: "active", roles: ["reader"] };
  assert.deepEqual(await control(installation, ["role", "list", projectId]), { projectId, revision: granted.revision, items: [member], nextCursor: null });
  assert.deepEqual((await control(installation, ["account", "list"])).items.map(item => item.accountId), [principalId, human.id].sort());
  await credential(installation, "enroll", human.id, { ...enroll, email: "human@fixture.invalid" });
  const enrolled = (await control(installation, ["account", "get", human.id])).account;
  assert.deepEqual([enrolled.enrollment, enrolled.roles, enrolled.adminRevision], ["active", { installation: [], projects: [{ projectId, roles: ["reader"] }] }, "0"]);
  // Every active enrolled human recovers locally; owner sessions and their special recovery are retired.
  await credential(installation, "recover", human.id, { newPassword: sentinel, factors: "preserve" });
  const revoked = await control(installation, ["role", "revoke", projectId, human.id, "reader", "--expected-revision", granted.revision]);
  assert.match(revoked.revision, REVISION_HEX); assert.notEqual(revoked.revision, granted.revision);
  assert.deepEqual(revoked, roleChange(projectId, human.id, "reader", false, true, revoked.revision));
  // The set is empty again, but neither 0 nor the grant's revision is current (ABA).
  for (const stale of ["0", granted.revision]) {
    assert.deepEqual(await control(installation, ["role", "grant", projectId, human.id, "reader", "--expected-revision", stale], 1), revisionConflict, "A stale revision of an equal set is refused.");
  }
  assert.deepEqual(await control(installation, ["role", "list", projectId]), { projectId, revision: revoked.revision, items: [], nextCursor: null });
  assert.deepEqual((await control(installation, ["account", "get", human.id])).account.roles, { installation: [], projects: [] });
  const disabled = await control(installation, ["account", "disable", human.id]);
  assert.deepEqual({ account: disabled.account, changed: disabled.changed, revokedTokens: disabled.revokedTokens },
    { account: { accountId: human.id, kind: "human", status: "disabled" }, changed: true, revokedTokens: 0 });
  assert.equal((await control(installation, ["account", "disable", human.id])).changed, false);
  assert.deepEqual(await control(installation, ["role", "grant", projectId, human.id, "reader", "--expected-revision", revoked.revision], 1),
    mutationRefusal("account_disabled", "conflict", 409), "No role is granted to a disabled account.");
  assert.deepEqual(await control(installation, ["role", "list", projectId]), { projectId, revision: revoked.revision, items: [], nextCursor: null });
  assert.deepEqual(await credential(installation, "recover", human.id, { newPassword: sentinel }, 1),
    mutationRefusal("account_disabled", "conflict", 409), "A disabled human cannot recover.");
  const safeHumanStatus = await cli(installation, ["status", "--principal-id", human.id]);
  assert.equal(safeHumanStatus.principal.status, "revoked");
  assert.equal(safeHumanStatus.maintenance, "not_loaded");
  assert(!JSON.stringify(safeHumanStatus).includes("human@fixture.invalid"));
  // Exercise raw main dispatch before global stripping. No input read or data publication on duplicate paths.
  const invalid = await cli(installation, ["status", "--data-dir", join(temporary, "must-not-create")], undefined, 1);
  assert.equal(invalid.code, "invalid_input"); assert(!existsSync(join(temporary, "must-not-create")));
  const prefixA = join(temporary, "prefix-rejected-a"), prefixB = join(temporary, "prefix-rejected-b");
  const prefixed = await finish(start(["dist/cli/index.js", "auth", "--data-dir", prefixA,
    "--data-dir", prefixB, "provider", "status"]));
  assert.equal(prefixed.code, 1, "duplicate global paths BEFORE provider must be rejected before ownership");
  assert.equal(JSON.parse(prefixed.stderr).code, "invalid_input");
  assert(!existsSync(prefixA)); assert(!existsSync(prefixB));
  const prefixValid = await finish(start(["dist/cli/index.js", "auth", "--data-dir", join(installation, "data"),
    "provider", "status", "--state-dir", join(installation, "state"), "--principal-id", principalId]));
  assert.equal(prefixValid.code, 0); assert.equal(JSON.parse(prefixValid.stdout).principal.enrollment, "active");

  // A real finite CLI child must remain alive with both actual locks after an uncertain dispose.
  const failingModule = join(emitted, "dispose-failure.mjs");
  writeFileSync(failingModule, `import { authenticationProvider as provider } from ${JSON.stringify(pathToFileURL(entry).href)};
export const authenticationProvider = { ...provider, async create(host, options) {
  const instance = await provider.create(host, options);
  return new Proxy(instance, { get(target, key) {
    if (key === 'dispose') return async () => { await target.dispose(); throw new Error('private-dispose-sentinel'); };
    const value = Reflect.get(target, key); return typeof value === 'function' ? value.bind(target) : value;
  } });
} };`, { mode: 0o600 });
  const fatal = join(temporary, "retained"); mkdirSync(fatal, { mode: 0o700 });
  // The account is created with the healthy module in better-auth, which account enroll writes in; only then is the
  // failing module configured, in that same mode (no switch to token mode), preserving the signing secret.
  await cli(fatal, ["configure", "--input-stdin"], configInput);
  await control(fatal, ["auth", "mode", "set", "better-auth"]);
  const fatalId = await createHuman(fatal);
  const fatalConfiguration = join(fatal, "data/authentication-provider.json");
  const healthyConfiguration = JSON.parse(readFileSync(fatalConfiguration, "utf8"));
  await cli(fatal, ["configure", "--input-stdin"], { ...configInput, module: failingModule, signingSecret: { kind: "preserve" } });
  const failingConfiguration = JSON.parse(readFileSync(fatalConfiguration, "utf8"));
  // Compared without quoting either value: a failing assertion must not print the signing secret.
  assert(typeof healthyConfiguration.secret === "string" && healthyConfiguration.secret.length > 0
    && failingConfiguration.secret === healthyConfiguration.secret, "The failing module keeps the signing secret.");
  assert(failingConfiguration.entry !== healthyConfiguration.entry, "The failing module is the configured one.");
  // Positive controls just before the write: better-auth is still the configured mode, and the account is active and unenrolled.
  assert.equal((await cli(fatal, ["status"])).configuredMode, "better-auth");
  const before = (await control(fatal, ["account", "get", fatalId])).account;
  assert.deepEqual([before.status, before.enrollment], ["active", "absent"]);
  const retained = start(["dist/cli/index.js", "account", "enroll", fatalId, "--input-stdin",
    "--data-dir", join(fatal, "data"), "--state-dir", join(fatal, "state")], enroll);
  const reported = () => /cleanupConfirmed[^\n]*\n/.test(retained.output().stderr);
  const deadline = Date.now() + 12000;
  while (!reported() && Date.now() < deadline) await pause(25);
  const { stdout: retainedStdout, stderr: retainedStderr } = retained.output();
  // Secret checks first, so no later assertion or parse error can quote the sentinel.
  assert(!`${retainedStdout}${retainedStderr}`.includes(sentinel)); assert(!retainedStderr.includes("private-dispose-sentinel"));
  assert(reported(), "The retained child reports its unconfirmed cleanup.");
  assert.equal(retainedStdout, "", "An unconfirmed cleanup prints no receipt.");
  const error = JSON.parse(retainedStderr.trim().split("\n").at(-1));
  assert.equal(error.code, "disposal_unconfirmed"); assert.equal(error.cleanupConfirmed, false); assert.equal(error.committed, true);
  assert(!("accountId" in error) && !("revision" in error), "The failure carries no receipt.");
  await pause(100); assert.equal(retained.child.exitCode, null); process.kill(retained.child.pid, 0);
  assert(existsSync(join(fatal, "state/controller.lock"))); assert(existsSync(join(fatal, "data/state.sqlite3.owner.lock")));
  assert.equal((await cli(fatal, ["status"], undefined, 1)).code, "admin_outcome_unknown");
  retained.child.kill("SIGKILL"); await retained.done; // Only our finite fixture process. Production never forces this exit.
  console.log(JSON.stringify({ result: "passed", emittedModuleSha256: createHash("sha256").update(readFileSync(entry)).digest("hex"),
    verified: ["fresh-built-cli-local-js-import", "retired-provider-principal-administration", "token-mode-identity-removed-operator-projects-create",
      "offline-configure-better-auth-zero-accounts-operator-create", "retired-provider-enroll-recover",
      "account-enroll-recover-stdin-exact-receipt", "retired-provider-knowledge-and-runtime-access", "account-role-grant-list-revoke-CAS-ABA-recover-disable",
      "strict-global-path-flags", "stable-material", "better-auth-failing-module-preserved-secret",
      "real-fatal-database-owner-process-retention"] }));
} finally {
  for (const child of children) child.kill("SIGKILL");
  rmSync(emitted, { recursive: true, force: true }); rmSync(temporary, { recursive: true, force: true });
}
