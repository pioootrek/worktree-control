import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { readFile, readdir, rename, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { setTimeout as pause } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import type { BackupJobDto } from "../../src/shared/contracts/backup-results";
import { SqliteStateStore } from "../../src/server/infrastructure/sqlite";
import { acquireControllerLock } from "../../src/server/controller-lock";
import { emitAuthenticationProvider, startControllerFixture, waitFor, type ControllerFixture, type FixtureCliResult } from "../support/controller-fixture";

const root = resolve(import.meta.dirname, "../..");
const password = "fixture-private-main-password-123";
const replacement = "fixture-private-main-recovered-456";
const faultHook = join(root, "tests/support/provider-driver-close-fault.mjs");
let emitted: string, entry: string, observedEntry: string, fixture: ControllerFixture | undefined;

beforeAll(async () => {
  ({ directory: emitted, entry } = await emitAuthenticationProvider("provider-main-emitted-"));
  observedEntry = join(emitted, "observed.mjs");
  await writeFile(observedEntry, `import { authenticationProvider as provider } from ${JSON.stringify(pathToFileURL(entry).href)};
export const authenticationProvider = { ...provider, async create(host, options) {
  const instance = await provider.create(host, options);
  return new Proxy(instance, { get(target, key) {
    if (key === "dispose") return async () => { await target.dispose(); process.stderr.write(\`fixture.provider_disposed pid=\${process.pid}\\n\`); };
    const value = Reflect.get(target, key); return typeof value === "function" ? value.bind(target) : value;
  } });
} };`, { mode: 0o600 });
});
afterEach(async () => { const current = fixture; fixture = undefined; await current?.close(); });
afterAll(async () => { if (emitted) await rm(emitted, { recursive: true, force: true }); });

function body(result: FixtureCliResult, code = 0) {
  let diagnostic = "unparseable";
  try { const parsed = JSON.parse(result.stderr); if (typeof parsed.code === "string" && /^[a-z_]{1,80}$/.test(parsed.code)) diagnostic = parsed.code; } catch { /* Success has no stderr. */ }
  expect(result.code, `Sanitized CLI error code: ${diagnostic}`).toBe(code); expect(result.signal).toBeNull();
  expect(result.stdout + result.stderr).not.toContain(password);
  expect(result.stdout + result.stderr).not.toContain(replacement);
  if (code === 0) { expect(result.stderr).toBe(""); return JSON.parse(result.stdout); }
  expect(result.stdout).toBe(""); return JSON.parse(result.stderr);
}
async function provider(f: ControllerFixture, args: string[], input?: unknown, code = 0) {
  return body(await f.cliResult(["auth", "provider", ...args], input), code);
}
function inspect<T>(f: ControllerFixture, operation: (database: Database.Database) => T): T {
  // Committed observation only, never a second writable controller/store owner.
  const database = new Database(join(f.paths.data, "state.sqlite3"), { readonly: true, fileMustExist: true });
  try { return operation(database); } finally { database.close(); }
}
/** Every stored authority row: credentials, legacy memberships, project and admin roles and their revisions. */
function authorityRows(f: ControllerFixture) {
  return inspect(f, database => Object.fromEntries(["principal_credentials", "knowledge_project_grants", "knowledge_role_bindings", "runtime_credential_scopes",
    "runtime_human_memberships", "account_grants", "role_revisions"]
    .map(table => [table, database.prepare(`SELECT * FROM ${table}`).all()])));
}
async function assertOwners(f: ControllerFixture, held: boolean) {
  for (const path of [join(f.paths.state, "controller.lock"), join(f.paths.data, "state.sqlite3.owner.lock")]) {
    expect(existsSync(path)).toBe(held);
    if (held) expect(JSON.parse(await readFile(path, "utf8")).pid).toBe(f.processState().pid);
  }
  if (held) {
    expect(() => acquireControllerLock(join(f.paths.state, "controller.lock"))).toThrow(/already running/);
    expect(() => new SqliteStateStore(join(f.paths.data, "state.sqlite3"))).toThrow(/already running/);
  } else {
    const lock = acquireControllerLock(join(f.paths.state, "controller.lock"));
    let store: SqliteStateStore | undefined;
    try { store = new SqliteStateStore(join(f.paths.data, "state.sqlite3")); }
    finally { await store?.closeAfterDrain(); lock.release(); }
  }
}
/** The canonical HTTPS origin of the provider configuration and of every better-auth boot. */
const ORIGIN = "https://controller.test";
const EMAIL = "human@fixture.invalid";
async function configure(f: ControllerFixture, source = entry) {
  expect(await provider(f, ["configure", "--input-stdin"], { module: source, origin: ORIGIN, signingSecret: { kind: "generate" } }))
    .toEqual({ configured: true, configurationRestartRequired: false });
}
/** A real mode transition through the live operator: select the next-start mode, then a new owner boot activates it. */
async function transition(f: ControllerFixture, mode: "better-auth" | "token" | "open", generation: number) {
  const active = body(await f.cliResult(["auth", "status"])).activeMode;
  expect(body(await f.cliResult(["auth", "mode", "set", mode]))).toMatchObject({ activeMode: active, configuredMode: mode, restartRequired: true });
  // Account mode requires the canonical HTTPS public URL; the other modes boot without one.
  await f.restart(mode === "better-auth" ? ["--public-url", ORIGIN] : []);
  expect(body(await f.cliResult(["auth", "status"]))).toMatchObject({ activeMode: mode, configuredMode: mode, restartRequired: false, generation });
}
/**
 * One operator refusal of the built CLI: exit 1, nothing on stdout, the public error body as the last stderr line.
 * `input` goes on standard input only; no password is ever echoed.
 */
async function refusal(f: ControllerFixture, args: string[], input?: unknown) {
  const result = await f.cliResult(args, input);
  // Checked before any message quotes the output.
  expect(result.stdout + result.stderr).not.toContain(password);
  expect(result.stdout + result.stderr).not.toContain(replacement);
  expect(result.code, args.join(" ")).toBe(1); expect(result.signal).toBeNull(); expect(result.stdout).toBe("");
  return JSON.parse(result.stderr.trim().split("\n").at(-1)!).error as Record<string, unknown>;
}
/** A private JSON input file of the current user (0600) in the fixture's private base directory. */
async function privateInput(f: ControllerFixture, name: string, value: unknown) {
  const path = join(f.paths.base, name);
  await writeFile(path, JSON.stringify(value), { mode: 0o600 });
  return path;
}
type CredentialVerb = "enroll" | "recover";
/**
 * One `account enroll|recover ACCOUNT_ID` of the built CLI (D3-1d): the account only as the argument, the JSON object
 * only from protected input (`--input-stdin`, or `--input-file` of a private file), never an argument and never with
 * `accountId`. The answer is exactly the receipt `{accountId, revision}` of this account, with a revision of 32
 * lowercase hex digits, and nothing on stderr; nothing of the input is echoed.
 */
async function credential(f: ControllerFixture, verb: CredentialVerb, accountId: string, input: Record<string, unknown>, source: "stdin" | "file" = "stdin") {
  const result = source === "file"
    ? await f.cliResult(["account", verb, accountId, "--input-file", await privateInput(f, `private-${verb}.json`, input)])
    : await f.cliResult(["account", verb, accountId, "--input-stdin"], input);
  const receipt = body(result);
  expect(Reflect.ownKeys(receipt).sort()).toEqual(["accountId", "revision"]);
  expect(receipt).toEqual({ accountId, revision: expect.stringMatching(REVISION) });
  return receipt as { accountId: string; revision: string };
}
/** A refused `account enroll|recover ACCOUNT_ID --input-stdin` with this input: exit 1, no receipt, no echo. */
const credentialRefusal = (f: ControllerFixture, verb: CredentialVerb, accountId: string, input: Record<string, unknown>) =>
  refusal(f, ["account", verb, accountId, "--input-stdin"], input);
/** A refusal of a mutation the runner delivered before its commit point. */
const notStarted = (category: string, status: number, reason: string) => ({ category, status, reason, retry: "none", effect: "not_started" });
/** The enrollment object of the one human of each case, as protected input. */
const ENROLLMENT = Object.freeze({ email: EMAIL, name: "Human", password });
const accountRefusal = (f: ControllerFixture, args: string[]) => refusal(f, ["account", ...args]);
/** The operator's role commands of the built CLI (D3-1b): `role list|grant|revoke` and `admin-role grant|revoke`. */
const role = async (f: ControllerFixture, ...args: string[]) => body(await f.cliResult(["role", ...args]));
const adminRole = async (f: ControllerFixture, ...args: string[]) => body(await f.cliResult(["admin-role", ...args]));
const REVISION = /^[0-9a-f]{32}$/;
/**
 * Outside better-auth every valid role command is `unavailable`/`accounts_not_enabled` before anything is read or
 * written, and none loads the provider.
 */
async function assertRolesNotEnabled(f: ControllerFixture, projectId: string, accountId: string) {
  const before = { accounts: accounts(f), authority: authorityRows(f) };
  expect(await refusal(f, ["role", "list", projectId])).toMatchObject({ category: "unavailable", reason: "accounts_not_enabled" });
  for (const args of [["role", "grant", projectId, accountId, "operator", "--expected-revision", "0"], ["role", "revoke", projectId, accountId, "operator", "--expected-revision", "0"],
    ["admin-role", "grant", accountId, "--expected-revision", "0"], ["admin-role", "revoke", accountId, "--expected-revision", "0"]]) {
    expect(await refusal(f, args)).toMatchObject({ category: "unavailable", reason: "accounts_not_enabled", effect: "not_started" });
  }
  expect({ accounts: accounts(f), authority: authorityRows(f) }).toEqual(before);
}
/** The live operator creates one human through the built CLI: active, with no enrollment, token or role. */
async function createHuman(f: ControllerFixture) {
  const created = body(await f.cliResult(["account", "create", "human"]));
  const accountId = created.account?.accountId as string;
  expect(typeof accountId).toBe("string");
  expect(created).toEqual({ account: { accountId, kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false } });
  expect(grants(f, accountId)).toEqual([]);
  return accountId;
}
/**
 * The live operator enrolls the human through `account enroll ID --input-file` (D3-1d). It must run in active
 * better-auth: enrollment is account administration, which loads the provider in this owner.
 */
async function enrollHuman(f: ControllerFixture, id: string) {
  expect(body(await f.cliResult(["auth", "status"]))).toMatchObject({ activeMode: "better-auth", restartRequired: false });
  return credential(f, "enroll", id, ENROLLMENT, "file");
}
/** A configured, healthy provider and one enrolled human, created and enrolled by the live operator in active better-auth mode. */
async function enroll(f: ControllerFixture, source = entry) {
  const { generation } = body(await f.cliResult(["auth", "status"]));
  await configure(f, source);
  await transition(f, "better-auth", generation);
  const id = await createHuman(f);
  await enrollHuman(f, id);
  return id;
}
/**
 * Outside better-auth `account enroll` and `account recover` are `unavailable`/`accounts_not_enabled` before anything
 * is read, loaded or written, whatever the account.
 */
async function assertCredentialsNotEnabled(f: ControllerFixture, accountId: string) {
  const before = { accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) };
  for (const [verb, input] of [["enroll", ENROLLMENT], ["recover", { newPassword: replacement }]] as const) {
    expect(await credentialRefusal(f, verb, accountId, input), verb).toMatchObject({ category: "unavailable", reason: "accounts_not_enabled", effect: "not_started" });
  }
  expect({ accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) }).toEqual(before);
}
/** Every human and agent account row, and no retired owner kind. */
function accounts(f: ControllerFixture) {
  return inspect(f, database => database.prepare("SELECT id, kind, status FROM remote_principals WHERE kind IN ('human','agent','owner') ORDER BY id").all());
}
function grants(f: ControllerFixture, accountId: string) {
  return inspect(f, database => database.prepare("SELECT role, scope_kind, project_id FROM account_grants WHERE account_id=?").all(accountId));
}
/** Every provider subject mapping and every stored better-auth row, in whichever of those tables this installation has. */
function providerRows(f: ControllerFixture) {
  return inspect(f, database => {
    const tables = database.prepare("SELECT name FROM sqlite_master WHERE type='table' AND (name='authentication_provider_subjects' OR name LIKE 'authentication\\_ba\\_%' ESCAPE '\\') ORDER BY name").all() as Array<{ name: string }>;
    return Object.fromEntries(tables.map(({ name }) => [name, database.prepare(`SELECT * FROM "${name}"`).all()]));
  });
}
/** A retired provider action (argv after `provider`) and the stdin body it took, if any. */
type Retired = readonly [args: string[], input?: unknown];
const PROBE = "retired-writer-probe";
const RETIRED_WRITERS: readonly Retired[] = [[["owner", "create"]], [["human", "create"]], [["human", "list"]], [["human", "list", "--limit", "1"]], [["human", "disable", "--principal-id", PROBE]]];
/**
 * The six retired provider access actions (D3-1b, dispositions 11.29 to 11.34), each with the exact body the retired
 * action accepted. Project roles are administered only by `role` and `admin-role`; nothing aliases them here.
 */
function retiredAccess(principalId: string, knowledgeId: string, runtimeId: string): Retired[] {
  const knowledge = { principalId, scope: { kind: "knowledge-project", id: knowledgeId } };
  const runtime = { principalId, scope: { kind: "runtime-project", id: runtimeId } };
  return [
    [["knowledge-access", "list", "--principal-id", principalId]],
    [["knowledge-access", "set", "--input-stdin"], { ...knowledge, role: "operator", permissions: ["knowledge:read", "knowledge:write"], expectedRevision: 0 }],
    [["knowledge-access", "revoke", "--input-stdin"], { ...knowledge, expectedRevision: 1 }],
    [["runtime-access", "list", "--principal-id", principalId]],
    [["runtime-access", "set", "--input-stdin"], { ...runtime, role: "reader", permissions: ["projects:read"], expectedRevision: 0 }],
    [["runtime-access", "revoke", "--input-stdin"], { ...runtime, expectedRevision: 1 }],
  ];
}
/**
 * The retired provider enrollment and recovery (D3-1d), each with a valid body on standard input or in a private file
 * as the retired action accepted it. Nothing aliases them to `account enroll` or `account recover`.
 */
async function retiredCredentials(f: ControllerFixture, principalId: string): Promise<Retired[]> {
  const file = await privateInput(f, "private-retired-enrollment.json", ENROLLMENT);
  return [
    [["enroll", "--principal-id", principalId, "--input-stdin"], ENROLLMENT],
    [["enroll", "--principal-id", principalId, "--input-file", file]],
    [["recover", "--principal-id", principalId, "--input-stdin"], { newPassword: replacement }],
    [["recover", "--principal-id", principalId, "--input-stdin"], { newPassword: replacement, factors: "reset" }],
  ];
}
/**
 * The retired provider account writers, enrollment and recovery and access actions are unknown actions on the built
 * CLI, whatever the mode, and write nothing: no account, authority row, provider subject or better-auth row.
 */
async function assertRetiredWriters(f: ControllerFixture, retired?: readonly Retired[]) {
  const actions = retired ?? [...RETIRED_WRITERS, ...await retiredCredentials(f, PROBE), ...retiredAccess(PROBE, PROBE, PROBE)];
  const before = { accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) };
  for (const [args, input] of actions) {
    expect(await provider(f, args, input, 1), args.join(" ")).toEqual({ code: "invalid_input", error: "Invalid protected provider administration input." });
  }
  expect({ accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) }).toEqual(before);
}
async function logFiles(f: ControllerFixture) {
  let logs = "";
  const files = await readdir(join(f.paths.state, "logs"), { recursive: true, withFileTypes: true });
  expect(files.length).toBeLessThan(100);
  for (const file of files) if (file.isFile()) logs += await readFile(join(file.parentPath, file.name), "utf8");
  return logs;
}
async function assertNoSecrets(f: ControllerFixture) {
  const config = JSON.parse(await readFile(join(f.paths.data, "authentication-provider.json"), "utf8"));
  const logs = f.diagnostics() + await logFiles(f);
  for (const secret of [password, replacement, config.secret, "fixture-driver-close-private-sentinel"]) expect(logs.includes(secret), "Sensitive provider material must not appear in logs.").toBe(false);
}

const SHUTDOWN_FAILED = "Controller shutdown did not complete cleanly.";
/** Every line of a failed shutdown after a signal, complete: a further word in one fails the comparison. */
const shutdownFailures = (f: ControllerFixture) => f.diagnostics().split("\n").filter(line => line.includes(SHUTDOWN_FAILED));
const shutdownFailure = (codes: string) => `${SHUTDOWN_FAILED} Known cause codes: ${codes}. The process keeps running and keeps the ownership it has not released.`;

describe("actual built CLI provider administration (isolated controller, zero managed projects)", () => {
  it.each(["token", "open"] as const)("dispatches the complete private IPC workflow outside core admission from active %s through live better-auth accounts and back", async mode => {
    const f = fixture = await startControllerFixture(0);
    if (mode === "open") { body(await f.cliResult(["auth", "mode", "set", "open"])); await f.restart(); }
    const policy = body(await f.cliResult(["auth", "status"])), authority = authorityRows(f);
    expect(policy).toMatchObject({ activeMode: mode, configuredMode: mode, restartRequired: false });
    // Outside better-auth the live operator's account administration is not enabled; the retired provider writers are unknown actions.
    expect(await accountRefusal(f, ["create", "human"])).toMatchObject({ category: "unavailable", reason: "accounts_not_enabled", effect: "not_started" });
    await assertRetiredWriters(f);
    await assertRolesNotEnabled(f, PROBE, PROBE);
    await assertCredentialsNotEnabled(f, PROBE);
    await configure(f);
    const configuration = await readFile(join(f.paths.data, "authentication-provider.json"));
    // Provider readiness alone selects better-auth: no account, enrollment or grant exists, and none is created.
    expect(body(await f.cliResult(["auth", "mode", "set", "better-auth"]))).toMatchObject({ activeMode: mode, configuredMode: "better-auth", restartRequired: true });
    expect(await provider(f, ["status"])).toMatchObject({ activeMode: mode, configuredMode: "better-auth", modeRestartRequired: true,
      maintenance: "ready", productionAccountModeAvailable: true });
    expect(accounts(f)).toEqual([]); expect(authorityRows(f)).toEqual(authority);
    await f.restart(["--public-url", ORIGIN]);
    expect(body(await f.cliResult(["auth", "status"]))).toMatchObject({ activeMode: "better-auth", configuredMode: "better-auth", restartRequired: false, generation: policy.generation });
    // Local diagnostics need no account; the installation token, which this mode refuses, is supplied and stays unused.
    const doctor = await f.cliResult(["doctor"]), configured = await f.cliResult(["config", "mcp"]);
    expect(doctor).toMatchObject({ code: 0, stdout: expect.stringMatching(/\(controller\).*: 0/) });
    expect(body(configured)).toMatchObject({ headers: { Authorization: expect.stringMatching(/^Bearer <[^<>]+>$/) } });
    for (const { stdout, stderr } of [doctor, configured]) expect((stdout + stderr).includes(f.installationToken)).toBe(false);
    const id = await createHuman(f);
    expect(body(await f.cliResult(["account", "list"]))).toMatchObject({ items: [{ accountId: id, kind: "human", status: "active" }], nextCursor: null });
    // In live better-auth the retired enrollment and recovery are still unknown actions and enroll nothing.
    await assertRetiredWriters(f, await retiredCredentials(f, id));
    // The account is named only by the argument: an object that names it too is refused before anything is sent or written.
    const unenrolled = { accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) };
    for (const named of [id, PROBE]) {
      expect(await credentialRefusal(f, "enroll", id, { ...ENROLLMENT, accountId: named })).toMatchObject({ category: "invalid_request", reason: "invalid_input", effect: "not_started" });
      expect(await credentialRefusal(f, "recover", id, { newPassword: replacement, accountId: named })).toMatchObject({ category: "invalid_request", reason: "invalid_input", effect: "not_started" });
    }
    // An unenrolled human has nothing to recover; the provider refuses before its commit point.
    expect(await credentialRefusal(f, "recover", id, { newPassword: replacement })).toEqual(notStarted("conflict", 409, "not_linked"));
    expect({ accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) }).toEqual(unenrolled);
    expect(await provider(f, ["status", "--principal-id", id])).toMatchObject({ principal: { id, kind: "human", status: "active", enrollment: "absent" } });
    const enrolled = await enrollHuman(f, id);
    const before = inspect(f, database => database.prepare("SELECT * FROM authentication_ba_account").get()) as { id: string; userId: string; password: string };
    const recovered = await credential(f, "recover", id, { newPassword: replacement });
    expect(recovered.revision).not.toBe(enrolled.revision);
    const after = inspect(f, database => database.prepare("SELECT * FROM authentication_ba_account").get()) as typeof before;
    expect(after.id).toBe(before.id); expect(after.userId).toBe(before.userId); expect(after.password).not.toBe(before.password);
    const status = await provider(f, ["status", "--principal-id", id]);
    expect(status).toMatchObject({ activeMode: "better-auth", configuredMode: "better-auth", modeRestartRequired: false, maintenance: "ready",
      productionAccountModeAvailable: true, principal: { id, kind: "human", status: "active", enrollment: "active" } });
    expect(status).not.toHaveProperty("owner");
    // A second enrollment of the same human is refused before its commit point and changes nothing.
    const recoveredRows = { accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) };
    expect(await credentialRefusal(f, "enroll", id, ENROLLMENT)).toEqual(notStarted("conflict", 409, "subject_conflict"));
    expect({ accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) }).toEqual(recoveredRows);
    // With the provider loaded in live better-auth, the retired writers are still unknown and nothing implies a role.
    await assertRetiredWriters(f, [[["owner", "create"]], [["human", "create"]], [["human", "disable", "--principal-id", id]],
      ...await retiredCredentials(f, id), ...retiredAccess(id, PROBE, PROBE)]);
    expect(accounts(f)).toEqual([{ id, kind: "human", status: "active" }]); expect(grants(f, id)).toEqual([]);
    // The pending return: the running better-auth owner keeps its boot mode until a new boot.
    expect(body(await f.cliResult(["auth", "mode", "set", mode]))).toMatchObject({ activeMode: "better-auth", configuredMode: mode, restartRequired: true });
    expect(await provider(f, ["status", "--principal-id", id])).toMatchObject({ activeMode: "better-auth", configuredMode: mode,
      modeRestartRequired: true, maintenance: "ready", principal: { id, kind: "human", enrollment: "active" } });
    await assertOwners(f, true);
    await f.restart();
    expect(body(await f.cliResult(["auth", "status"]))).toMatchObject({ activeMode: mode, configuredMode: mode, restartRequired: false, generation: policy.generation });
    expect(createHash("sha256").update(await readFile(join(f.paths.data, "authentication-provider.json"))).digest("hex"))
      .toBe(createHash("sha256").update(configuration).digest("hex"));
    expect(authorityRows(f)).toEqual(authority);
    expect(inspect(f, database => database.prepare("SELECT count(*) n FROM principal_credentials").get())).toEqual({ n: 0 });
    expect(await (await fetch(`${f.endpoint}/api/auth/status`)).json()).toEqual({ mode, loginAvailable: false });
    // Open mode serves the operations surface without a credential, token mode with the installation's.
    const described = await fetch(`${f.endpoint}/api/operations/session.describe`, { method: "POST", body: "{}",
      headers: { "Content-Type": "application/json", ...(mode === "token" ? { "X-Worktree-Control-Token": f.installationToken } : {}) } });
    expect([described.status, await described.json()]).toMatchObject([200, { mode, fullAuthority: true }]);
    expect((await f.requestResult("/api/auth/sign-in/email", { method: "POST", body: JSON.stringify({ email: EMAIL, password: replacement }) })).status).toBe(401);
    expect(await accountRefusal(f, ["list"])).toMatchObject({ category: "unavailable", reason: "accounts_not_enabled" });
    await assertRolesNotEnabled(f, PROBE, id);
    // Back outside better-auth the enrolled human can neither be enrolled again nor recovered; nothing loads the provider.
    await assertCredentialsNotEnabled(f, id);
    expect(await provider(f, ["status", "--principal-id", id])).toMatchObject({ activeMode: mode, maintenance: "not_loaded", principal: { id, enrollment: "active" } });
    expect(accounts(f)).toEqual([{ id, kind: "human", status: "active" }]);
    await assertOwners(f, true); await assertNoSecrets(f);
    const pid = f.processState().pid!;
    await f.stop(); // Sends actual SIGTERM; checks exit 0 instead of accepting a killed fixture.
    expect(f.processState()).toEqual({ pid, code: 0, signal: null }); expect(() => process.kill(pid, 0)).toThrow();
    await assertOwners(f, false); expect(existsSync(join(f.paths.state, "admin.sock"))).toBe(false);
  }, 120_000);

  it("administers an operator-created human's project and admin roles through the actual built CLI, with no provider load for local metadata", async () => {
    const f = fixture = await startControllerFixture(0);
    const { generation } = body(await f.cliResult(["auth", "status"]));
    // The content project comes from the operator's `projects create` (project.create without a registration),
    // through the controller's private socket, independent of any account or enrollment. The retired identity
    // command (D3-3b) is refused before any path, lock or request and creates nothing.
    const removed = await f.cliResult(["identity", "create-knowledge-project", "--name", "Human integration"]);
    expect(removed).toMatchObject({ code: 1, signal: null, stdout: "" });
    expect(removed.stderr).toContain("The identity command was removed. Use projects create --name NAME for a project");
    const created = body(await f.cliResult(["projects", "create", "--name", "Human integration"]));
    expect(created).toEqual({ project: { projectId: expect.any(String), name: "Human integration", status: "active", revision: 1 }, registration: null });
    const projectId = created.project.projectId as string;
    expect(JSON.parse((await f.cliResult(["projects", "list"])).stdout)).toMatchObject({ items: [{ projectId, name: "Human integration", registrations: [] }] });
    await configure(f);
    await transition(f, "better-auth", generation);
    const id = await createHuman(f);
    const detail = (roles: { installation: string[]; projects: Array<{ projectId: string; roles: string[] }> }, adminRevision: string) =>
      ({ account: { accountId: id, kind: "human", status: "active", enrollment: "absent", tokens: [], tokensTruncated: false, roles, adminRevision } });
    expect(body(await f.cliResult(["account", "get", id]))).toEqual(detail({ installation: [], projects: [] }, "0"));
    // With the provider loaded in live better-auth, the retired enrollment, recovery and access actions are unknown and write nothing.
    await assertRetiredWriters(f, [...await retiredCredentials(f, id), ...retiredAccess(id, projectId, PROBE)]);
    expect(grants(f, id)).toEqual([]);
    expect(body(await f.cliResult(["account", "get", id]))).toEqual(detail({ installation: [], projects: [] }, "0"));

    // Local metadata needs no provider: a token boot does not load it, and role administration is not enabled there.
    await transition(f, "token", generation);
    expect(await provider(f, ["status"])).toMatchObject({ configuration: "valid", activeMode: "token", maintenance: "not_loaded" });
    await assertRolesNotEnabled(f, projectId, id);
    await assertRetiredWriters(f, [...await retiredCredentials(f, id), ...retiredAccess(id, projectId, PROBE)]);
    expect(await accountRefusal(f, ["get", id])).toMatchObject({ category: "unavailable", reason: "accounts_not_enabled" });
    // Enrollment is account administration now (D3-1d): a token boot refuses it before any read, load or write.
    await assertCredentialsNotEnabled(f, id);
    expect(await provider(f, ["status", "--principal-id", id])).toMatchObject({ maintenance: "not_loaded", principal: { id, enrollment: "absent" } });

    // Back in better-auth the live operator enrolls the human, which grants nothing, then administers the roles,
    // each a compare-and-set on the revision it read.
    await transition(f, "better-auth", generation);
    expect(body(await f.cliResult(["account", "get", id]))).toEqual(detail({ installation: [], projects: [] }, "0"));
    const beforeEnrollment = authorityRows(f);
    await enrollHuman(f, id);
    expect(authorityRows(f)).toEqual(beforeEnrollment); expect(grants(f, id)).toEqual([]);
    const enrolled = (roles: Parameters<typeof detail>[0], adminRevision: string) => {
      const value = detail(roles, adminRevision); return { account: { ...value.account, enrollment: "active" } };
    };
    expect(body(await f.cliResult(["account", "get", id]))).toEqual(enrolled({ installation: [], projects: [] }, "0"));
    expect(await role(f, "list", projectId)).toEqual({ projectId, revision: "0", items: [], nextCursor: null });
    const grantArgs = ["grant", projectId, id, "operator", "--expected-revision", "0", "--idempotency-key", "integration-role-grant"];
    const granted = await role(f, ...grantArgs);
    expect(granted).toEqual({ projectId, accountId: id, role: "operator", granted: true, changed: true, revision: expect.stringMatching(REVISION) });
    const projectRevision = granted.revision as string;
    // The retained answer replays; at the old revision any other change is a conflict before any write.
    expect(await role(f, ...grantArgs)).toEqual(granted);
    const afterGrant = authorityRows(f);
    expect(await refusal(f, ["role", "grant", projectId, id, "reader", "--expected-revision", "0"]))
      .toMatchObject({ category: "conflict", reason: "role_revision_conflict", effect: "not_started" });
    expect(await refusal(f, ["role", "revoke", projectId, id, "operator", "--expected-revision", "0"]))
      .toMatchObject({ category: "conflict", reason: "role_revision_conflict", effect: "not_started" });
    expect(authorityRows(f)).toEqual(afterGrant);
    expect(await role(f, "list", projectId)).toEqual({ projectId, revision: projectRevision,
      items: [{ accountId: id, kind: "human", status: "active", roles: ["operator"] }], nextCursor: null });
    // The installation admin role is granted only by admin-role, at the revision account.get reports.
    const admin = await adminRole(f, "grant", id, "--expected-revision", "0");
    expect(admin).toEqual({ projectId: null, accountId: id, role: "admin", granted: true, changed: true, revision: expect.stringMatching(REVISION) });
    expect(await refusal(f, ["admin-role", "grant", id, "--expected-revision", "0"]))
      .toMatchObject({ category: "conflict", reason: "role_revision_conflict", effect: "not_started" });
    const held = enrolled({ installation: ["admin"], projects: [{ projectId, roles: ["operator"] }] }, admin.revision as string);
    expect(body(await f.cliResult(["account", "get", id]))).toEqual(held);
    expect(grants(f, id)).toEqual(expect.arrayContaining([{ role: "operator", scope_kind: "project", project_id: projectId }, { role: "admin", scope_kind: "installation", project_id: null }]));
    expect(grants(f, id)).toHaveLength(2);

    // Real recovery replaces the password and leaves every role, revision, membership and credential as it was.
    const beforeRecovery = authorityRows(f);
    await credential(f, "recover", id, { newPassword: replacement, factors: "preserve" });
    expect(authorityRows(f)).toEqual(beforeRecovery);
    expect(body(await f.cliResult(["account", "get", id]))).toEqual(held);

    // The revokes, each at its current revision; the operator may revoke the last active admin.
    const revoked = await role(f, "revoke", projectId, id, "operator", "--expected-revision", projectRevision);
    expect(revoked).toEqual({ projectId, accountId: id, role: "operator", granted: false, changed: true, revision: expect.stringMatching(REVISION) });
    expect(revoked.revision).not.toBe(projectRevision);
    expect(await refusal(f, ["role", "grant", projectId, id, "operator", "--expected-revision", projectRevision]))
      .toMatchObject({ category: "conflict", reason: "role_revision_conflict", effect: "not_started" });
    const demoted = await adminRole(f, "revoke", id, "--expected-revision", admin.revision as string);
    expect(demoted).toEqual({ projectId: null, accountId: id, role: "admin", granted: false, changed: true, revision: expect.stringMatching(REVISION) });
    expect(demoted.revision).not.toBe(admin.revision);
    expect(await role(f, "list", projectId)).toEqual({ projectId, revision: revoked.revision, items: [], nextCursor: null });
    expect(body(await f.cliResult(["account", "get", id]))).toEqual(enrolled({ installation: [], projects: [] }, demoted.revision as string));
    expect(grants(f, id)).toEqual([]);

    // Disabling is account administration again: only active better-auth enables it.
    expect(body(await f.cliResult(["account", "disable", id]))).toMatchObject({ account: { accountId: id, kind: "human", status: "disabled" }, changed: true });
    expect(body(await f.cliResult(["account", "disable", id]))).toMatchObject({ account: { accountId: id, kind: "human", status: "disabled" }, changed: false });
    expect(body(await f.cliResult(["account", "list"]))).toMatchObject({ items: [{ accountId: id, kind: "human", status: "disabled" }], nextCursor: null });
    // A disabled account receives no role.
    const disabledRevision = (await role(f, "list", projectId)).revision as string;
    expect(await refusal(f, ["role", "grant", projectId, id, "reader", "--expected-revision", disabledRevision])).toMatchObject({ effect: "not_started" });
    // Recovery does not re-enable a disabled account, and a disabled human is never enrolled again.
    const disabledRows = { accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) };
    expect(await credentialRefusal(f, "recover", id, { newPassword: password })).toEqual(notStarted("conflict", 409, "account_disabled"));
    expect(await credentialRefusal(f, "enroll", id, ENROLLMENT)).toEqual(notStarted("conflict", 409, "account_disabled"));
    expect({ accounts: accounts(f), authority: authorityRows(f), provider: providerRows(f) }).toEqual(disabledRows);
    expect(accounts(f)).toEqual([{ id, kind: "human", status: "revoked" }]); expect(grants(f, id)).toEqual([]);
    expect(inspect(f, db => db.prepare("SELECT count(*) n FROM principal_credentials").get())).toEqual({ n: 0 });
    await assertNoSecrets(f); await assertOwners(f, true);
    const pid = f.processState().pid!;
    await f.stop(); // Actual SIGTERM; exit 0 is required, a killed fixture is not accepted.
    expect(f.processState()).toEqual({ pid, code: 0, signal: null }); expect(() => process.kill(pid, 0)).toThrow();
    await assertOwners(f, false); expect(existsSync(join(f.paths.state, "admin.sock"))).toBe(false);
  }, 120_000);

  it("cleans both actual owners and HTTP listeners after a real admin listener start refusal", async () => {
    const f = fixture = await startControllerFixture(0);
    await f.stop();
    const socket = join(f.paths.state, "admin.sock"); await writeFile(socket, "fixture-foreign-file", { mode: 0o600 });
    await expect(f.restart()).rejects.toThrow("Refusing to replace non-socket file");
    expect(f.processState().code).toBe(1);
    expect(() => process.kill(f.processState().pid!, 0)).toThrow();
    await assertOwners(f, false); expect(await readFile(socket, "utf8")).toBe("fixture-foreign-file");
    await expect(fetch(`${f.endpoint}/api/auth/status`)).rejects.toThrow();
  });

  it("retains the actual SIGTERM process and both owners when SQLite close fails after successful provider disposal", async () => {
    const f = fixture = await startControllerFixture(0, [], { nodeArguments: ["--import", faultHook] });
    try {
      await enroll(f, observedEntry);
      await writeFile(join(f.paths.data, "fixture-driver-close-failure"), "armed");
      // Earlier boots disposed their own provider; only this owner's disposal counts.
      const disposed = `fixture.provider_disposed pid=${f.processState().pid}`;
      f.signal("SIGTERM");
      await waitFor(() => f.diagnostics().includes(SHUTDOWN_FAILED) || null, 10_000, () => "Signal failure callback did not run.");
      await pause(250); expect(f.processState().code).toBeNull(); expect(f.processState().signal).toBeNull();
      await assertOwners(f, true); await assertNoSecrets(f);
      expect(shutdownFailures(f)).toEqual([shutdownFailure("SQLITE_IOERR_CLOSE")]);
      expect(f.diagnostics()).toContain("fixture.driver_close_refused");
      expect(f.diagnostics()).toContain(disposed);
      expect(f.diagnostics().indexOf(disposed)).toBeLessThan(f.diagnostics().indexOf("fixture.driver_close_refused"));
      expect(existsSync(join(f.paths.state, "admin.sock"))).toBe(false);
      await expect(fetch(`${f.endpoint}/api/auth/status`)).rejects.toThrow();
    } finally { await f.terminateFailedController(); }
  });

  it("retains the actual SIGTERM process and both owners, and names the fence, when the security fence has latched", async () => {
    const f = fixture = await startControllerFixture(0);
    try {
      // The witness of this fixture's own database leaves its place, which latches the live fence for good: only a
      // lack of space ever regains. Nothing is written, and no fault is injected into the controller.
      await rename(join(f.paths.data, "state.sqlite3.security", "witness.json"), join(f.paths.base, "moved-witness.json"));
      expect((await f.operation("session.describe", {})).status).toBe(503);
      await waitFor(async () => (await logFiles(f)).includes("security_fence.latched") || null, 10_000, () => "The live fence did not latch.");
      expect(f.processState()).toMatchObject({ code: null, signal: null });
      f.signal("SIGTERM");
      await waitFor(() => f.diagnostics().includes(SHUTDOWN_FAILED) || null, 10_000, () => "Signal failure callback did not run.");
      await pause(250); expect(f.processState()).toMatchObject({ code: null, signal: null });
      // The test queue cannot read its pending runs, so the database is never closed; its refusal is the latch's own.
      expect(shutdownFailures(f)).toEqual([shutdownFailure("security_fence_pending")]);
      await assertOwners(f, true);
      expect(existsSync(join(f.paths.state, "admin.sock"))).toBe(false);
      await expect(fetch(`${f.endpoint}/api/auth/status`)).rejects.toThrow();
    } finally { await f.terminateFailedController(); }
  });

  it("retains the actual startup owner when admin binding refuses and subsequent SQLite cleanup fails", async () => {
    const f = fixture = await startControllerFixture(0, [], { nodeArguments: ["--import", faultHook] });
    await f.stop();
    await writeFile(join(f.paths.state, "admin.sock"), "fixture-foreign-file", { mode: 0o600 });
    await writeFile(join(f.paths.data, "fixture-driver-close-failure"), "armed");
    const restarting = f.restart().catch(error => error);
    try {
      await waitFor(() => f.diagnostics().includes("Provider cleanup is unconfirmed; ownership is retained.") || null,
        10_000, () => "Actual listener-start failure retention branch did not run.");
      expect(f.diagnostics()).toContain("fixture.driver_close_refused");
      await pause(250); expect(f.processState().code).toBeNull(); expect(f.processState().signal).toBeNull();
      await assertOwners(f, true);
      await expect(fetch(`${f.endpoint}/api/auth/status`)).rejects.toThrow();
    } finally { await f.terminateFailedController(); await restarting; }
  });

  it("retains the actual restore-failure process and both owners after successful provider disposal then failed SQLite close", async () => {
    const f = fixture = await startControllerFixture(0, [], { backups: true, nodeArguments: ["--import", faultHook] });
    try {
      // Account enrollment runs in active better-auth and loads the provider in this owner. The live operator's
      // admin-socket backup commands act as the local administrator in every mode, so the same better-auth owner takes
      // the copy and admits the restore whose cleanup fails.
      await enroll(f, observedEntry);
      expect(await provider(f, ["status"])).toMatchObject({ activeMode: "better-auth", configuredMode: "better-auth", modeRestartRequired: false, maintenance: "ready" });
      const disposed = `fixture.provider_disposed pid=${f.processState().pid}`;
      expect(f.diagnostics()).not.toContain(disposed);
      const copy = body(await f.cliResult(["backup", "create", "--idempotency-key", "provider-restore-copy"])) as BackupJobDto;
      expect(copy.backupId).toMatch(/^backup-/);
      await waitFor(async () => (body(await f.cliResult(["backup", "status", "--idempotency-key", "provider-restore-copy", "--request", "create"])) as BackupJobDto).state === "succeeded" || null,
        10_000, () => "Pre-fault backup did not complete.");
      await writeFile(join(f.paths.data, "fixture-driver-close-failure"), "armed");
      expect(body(await f.cliResult(["backup", "restore", copy.backupId, "--confirm", "replace-entire-installation", "--idempotency-key", "provider-restore-failure"])))
        .toEqual({ operationId: expect.any(String), backupId: copy.backupId, createdAt: expect.any(String), state: "requested" });
      await waitFor(() => f.diagnostics().includes("Restore cleanup is unconfirmed; ownership retained.") || null, 10_000, () => "Actual restore-failure callback did not run.");
      expect(f.diagnostics()).toContain("fixture.driver_close_refused");
      expect(f.diagnostics()).toContain(disposed);
      expect(f.diagnostics().indexOf(disposed)).toBeLessThan(f.diagnostics().indexOf("fixture.driver_close_refused"));
      // Wait for natural event-loop exhaustion, not merely the synchronous callback return.
      await pause(500);
      const paths = [join(f.paths.state, "controller.lock"), join(f.paths.data, "state.sqlite3.owner.lock")];
      const lockFilesPresent = paths.every(existsSync);
      const lockPidsMatch = (await Promise.all(paths.map(path => readFile(path, "utf8"))))
        .every(value => JSON.parse(value).pid === f.processState().pid);
      let ownerAlive = true;
      try { process.kill(f.processState().pid!, 0); } catch { ownerAlive = false; }
      console.log("restore-retention-evidence", JSON.stringify({ injectedDriverCloseFailure: true, providerDisposed: true,
        restoreFailureCallbackObserved: true, ...f.processState(), lockFilesPresent, lockPidsMatch, ownerAlive }));
      expect(lockFilesPresent).toBe(true); expect(lockPidsMatch).toBe(true);
      await assertNoSecrets(f);
      expect(f.processState(), "Restore cleanup claimed retained ownership, but the owner must remain alive.").toMatchObject({ code: null, signal: null });
      await assertOwners(f, true); await assertNoSecrets(f);
    } finally { await f.terminateFailedController(); }
  }, 120_000);
});
