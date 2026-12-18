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
  assert.equal(result.code, expectedCode, `emitted CLI result: ${result.stderr}`);
  assert(!`${result.stdout}${result.stderr}`.includes(sentinel));
  if (expectedCode === 0 && args[0] === "configure") assert.equal(result.stderr.trim(), '{"event":"authentication.provider_configuration_written"}');
  return JSON.parse(expectedCode === 0 ? result.stdout : result.stderr);
}
/**
 * One emitted `auth mode` or `account` command of the same installation, offline under the controller lock. The
 * account commands print their result on stdout and a refusal as `{"error":...}` on the last stderr line.
 */
async function control(directory, args, expectedCode = 0) {
  const result = await finish(start(["dist/cli/index.js", ...args, "--data-dir", join(directory, "data"), "--state-dir", join(directory, "state")]));
  assert.equal(result.code, expectedCode, `emitted CLI result: ${args.slice(0, 2).join(" ")}`);
  assert(!`${result.stdout}${result.stderr}`.includes(sentinel));
  if (expectedCode !== 0) return JSON.parse(result.stderr.trim().split("\n").at(-1));
  return result.stdout.trim() ? JSON.parse(result.stdout) : null;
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
/**
 * One emitted legacy `identity` command of the same installation in token mode, offline under the controller lock. Its
 * administrator is the installation token, passed only in the child's environment (never an argument, never printed),
 * with every inherited credential variable removed so no other credential is presented first.
 */
async function identity(directory, args, installationToken) {
  const env = Object.fromEntries(Object.entries(process.env).filter(([name]) => !CREDENTIAL_VARIABLE.test(name)));
  const run = start(["dist/cli/index.js", "identity", ...args, "--data-dir", join(directory, "data"), "--state-dir", join(directory, "state")],
    undefined, { ...env, WORKTREE_CONTROL_TOKEN: installationToken });
  assert(!run.child.spawnargs.some(value => value.includes(installationToken)));
  const result = await finish(run);
  assert(!`${result.stdout}${result.stderr}`.includes(installationToken));
  assert(!`${result.stdout}${result.stderr}`.includes(sentinel));
  assert.equal(result.code, 0, `emitted CLI result: identity ${args[0]}: ${result.stderr}`);
  return JSON.parse(result.stdout);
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
  // A fresh installation starts in token mode. Its supported Knowledge project writer there is the installation
  // token through the emitted `identity` command (the security fence refuses raw SQLite writes). The project is
  // created before better-auth is selected; the token is held only in memory for this one child.
  const installationToken = (await control(installation, ["auth", "token", "generate"])).token;
  assert(typeof installationToken === "string" && installationToken.length > 0);
  const { project: knowledgeProject } = await identity(installation, ["create-knowledge-project", "--name", "Human knowledge"], installationToken);
  assert(typeof knowledgeProject.id === "string" && knowledgeProject.id.length > 0);
  assert.deepEqual(knowledgeProject, { id: knowledgeProject.id, name: "Human knowledge", status: "active", revision: 1,
    createdAt: knowledgeProject.createdAt, updatedAt: knowledgeProject.createdAt });
  await control(installation, ["auth", "mode", "set", "better-auth"]);
  assert.deepEqual(await control(installation, ["account", "list"]), { items: [], nextCursor: null }, "better-auth is selected with zero accounts.");
  const principalId = await createHuman(installation);
  const enroll = { email: "first-human@fixture.invalid", name: "First human", password: sentinel };
  assert.deepEqual(await cli(installation, ["enroll", "--principal-id", principalId, "--input-stdin"], enroll), { principalId, enrolled: true });
  assert.deepEqual(await cli(installation, ["recover", "--principal-id", principalId, "--input-stdin"], { newPassword: sentinel }), { principalId, recovered: true });
  assert.deepEqual(readFileSync(configuration), material);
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
  const projectId = knowledgeProject.id, emptyRoles = { projectId, revision: "0", items: [], nextCursor: null };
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
  await cli(installation, ["enroll", "--principal-id", human.id, "--input-stdin"], { ...enroll, email: "human@fixture.invalid" });
  const enrolled = (await control(installation, ["account", "get", human.id])).account;
  assert.deepEqual([enrolled.enrollment, enrolled.roles, enrolled.adminRevision], ["active", { installation: [], projects: [{ projectId, roles: ["reader"] }] }, "0"]);
  // Every active enrolled human recovers locally; owner sessions and their special recovery are retired.
  assert.deepEqual(await cli(installation, ["recover", "--principal-id", human.id, "--input-stdin"], { newPassword: sentinel }), { principalId: human.id, recovered: true });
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
  assert.equal((await cli(installation, ["recover", "--principal-id", human.id, "--input-stdin"], { newPassword: sentinel }, 1)).code, "principal_unavailable", "A disabled human cannot recover.");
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
  // The account is created with the healthy module; only then is the failing module configured, keeping the signing secret.
  await cli(fatal, ["configure", "--input-stdin"], configInput);
  await control(fatal, ["auth", "mode", "set", "better-auth"]);
  const fatalId = await createHuman(fatal);
  // Token mode needs an installation token; the fixture's is never printed or kept.
  await control(fatal, ["auth", "token", "generate"]);
  await control(fatal, ["auth", "mode", "set", "token"]);
  await cli(fatal, ["configure", "--input-stdin"], { ...configInput, module: failingModule, signingSecret: { kind: "preserve" } });
  const retained = start(["dist/cli/index.js", "auth", "provider", "enroll", "--principal-id", fatalId, "--input-stdin",
    "--data-dir", join(fatal, "data"), "--state-dir", join(fatal, "state")], enroll);
  const deadline = Date.now() + 12000;
  while (!retained.output().stderr.includes("cleanupConfirmed") && Date.now() < deadline) await pause(25);
  const error = JSON.parse(retained.output().stderr);
  assert.equal(error.code, "disposal_unconfirmed"); assert.equal(error.cleanupConfirmed, false); assert.equal(error.committed, true);
  assert(!JSON.stringify(retained.output()).includes(sentinel)); assert(!retained.output().stderr.includes("private-dispose-sentinel"));
  await pause(100); assert.equal(retained.child.exitCode, null); process.kill(retained.child.pid, 0);
  assert(existsSync(join(fatal, "state/controller.lock"))); assert(existsSync(join(fatal, "data/state.sqlite3.owner.lock")));
  assert.equal((await cli(fatal, ["status"], undefined, 1)).code, "admin_outcome_unknown");
  retained.child.kill("SIGKILL"); await retained.done; // Only our finite fixture process. Production never forces this exit.
  console.log(JSON.stringify({ result: "passed", emittedModuleSha256: createHash("sha256").update(readFileSync(entry)).digest("hex"),
    verified: ["fresh-built-cli-local-js-import", "retired-provider-principal-administration", "token-mode-installation-token-knowledge-project",
      "offline-configure-better-auth-zero-accounts-operator-create-enroll-recover",
      "retired-provider-knowledge-and-runtime-access", "account-role-grant-list-revoke-CAS-ABA-recover-disable", "strict-global-path-flags", "stable-material", "real-fatal-database-owner-process-retention"] }));
} finally {
  for (const child of children) child.kill("SIGKILL");
  rmSync(emitted, { recursive: true, force: true }); rmSync(temporary, { recursive: true, force: true });
}
