// Finite installed-artifact acceptance. All writable state and listeners belong to this fixture.
import assert from "node:assert/strict";
import { acceptanceError, failureReport } from "./package-rbac-report.mjs";
import { existsSync } from "node:fs";
import { execFile, spawn } from "node:child_process";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { chmod, cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { request as httpsRequest } from "node:https";
import { request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual, promisify } from "node:util";
import { installProductionPrefix, installedSqlite, productionInstallEnvironment, proveRemovedMcpAddress, removedMcpRequest, UNKNOWN_API_PATH } from "./package-install.mjs";
import { PUBLIC_BASELINE, verifyPublicBaseline } from "./package-artifact.mjs";
import { assertReleasePair, PROVIDER_RELEASE_FILES, shrinkwrapClosure } from "./provider-release.mjs";
import {
  byOperation, createKnowledgeAcceptance, KNOWLEDGE_ATTACHMENT_TOOLS, KNOWLEDGE_CONTENT_TOOLS, KNOWLEDGE_FULL_AUTHORITY_TOOLS, KNOWLEDGE_MODULE_URL, KNOWLEDGE_TOOLS,
  RETIRED_LEGACY_KNOWLEDGE, withKnowledgeOperationTools,
} from "./package-rbac-knowledge.mjs";
const exec = promisify(execFile);
const repository = resolve(import.meta.dirname, "..");
// Baselines: `public-0.1.1` (default) fetches the exact registry release and checks
// its pinned digests; `fresh` installs only the candidate; a positional JSON file
// selects an explicitly fingerprinted installed historical package.
const argument = name => { const index = process.argv.indexOf(name); return index < 0 ? undefined : process.argv[index + 1]; };
const legacyInput = process.argv[2] && !process.argv[2].startsWith("--") ? process.argv[2] : undefined;
const input = legacyInput ? JSON.parse(await readFile(legacyInput, "utf8")) : {};
const baseline = legacyInput ? "historical-installed" : argument("--baseline") ?? `public-${PUBLIC_BASELINE.version}`;
assert(["historical-installed", `public-${PUBLIC_BASELINE.version}`, "fresh"].includes(baseline), "Unsupported baseline.");
const CURRENT_SCHEMA = 63;
const reportPath = resolve(argument("--report") ?? join(repository, "dist/rbac-artifacts", `acceptance-${baseline}.json`));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
let oldRoot, oldCli;
if (baseline === "historical-installed") {
  assert.equal(typeof input.oldPackage, "string");
  oldRoot = await realpath(input.oldPackage); oldCli = join(oldRoot, "dist/cli/index.js");
  assert.equal(digest(await readFile(oldCli)), input.oldCliSha256, "Explicit old executable fingerprint must match.");
}
const root = await mkdtemp(join(tmpdir(), "wtc-rbac-installed-"));
const children = new Set(), steps = [], clients = [], operationsMatrix = [];
const EXPECTED_OPERATIONS_MATRIX_KEYS = [
  "api-bearer/open",
  "api-bearer/token",
  "api-bearer/better-auth",
  "api-cookie/open",
  "api-cookie/token",
  "api-cookie/better-auth",
  "unix/open",
  "unix/token",
  "unix/better-auth",
  "worker-tls/open",
  "worker-tls/token",
  "worker-tls/better-auth",
  "mcp/open",
  "mcp/token",
  "mcp/better-auth",
  "cli-socket/open",
  "cli-socket/token",
  "cli-socket/better-auth",
  "cli-offline/open",
  "cli-offline/token",
  "cli-offline/better-auth"
];
const operationRefusal = (reason, category = "unauthenticated", status = 401, retry = "reauthenticate") => ({ error: { category, status, reason, retry, effect: null } });
const mutationRefusal = (reason, category, status, retry = "none", effect = "not_started") => ({ error: { category, status, reason, retry, effect } });
const matrixCell = (surface, mode, actor, listener, refusal, step) => operationsMatrix.push({ surface, mode, actor, listener, refusal, step });
let controller, cleanupConfirmed = false;
/**
 * `storedCredential`: a stored identity credential that must be refused on every operations listener (an old owner
 * session after an upgrade; in the fresh lane, which never had an owner, an agent token revoked before any start).
 */
let native, operationsSdk, storedCredential;
/** The email of the one enrolled human of the fixture: the converted former owner, or the fresh lane's operator-created human. */
const HUMAN_EMAIL = "human@fixture.invalid";
/** D3-1d: the human an administrator enrolls over the API, and the address of every refused enrollment. */
const SECOND_EMAIL = "second@fixture.invalid", MATRIX_EMAIL = "refused@fixture.invalid";
/** Addresses and names the fixture enrolls with: no retained record or audit row may hold one (the provider's own tables do). */
const enrollmentNeedles = new Set([HUMAN_EMAIL, SECOND_EMAIL, MATRIX_EMAIL, "Fresh human", "Converted human", "Second human", "Refused enrollment"]);
const secretValues = new Set();
/**
 * D3-1d: every password this fixture sends (enrollment, recovery and the refusal matrices). None may reach CLI output,
 * the controller's output, a retained record, an audit row, the database file, its WAL or a copy of it, or the report.
 */
const passwordNeedles = new Set();
const fixturePassword = () => { const value = `finite-${randomBytes(20).toString("hex")}`; secretValues.add(value); passwordNeedles.add(value); return value; };
const password = fixturePassword(), replacement = fixturePassword();
/** The one human's current password: every recovery of that account changes it. */
let humanPassword = password;
const data = join(root, "data"), state = join(root, "state"), origin = "https://controller.test";
let directoryArgs = ["--data-dir", data, "--state-dir", state];
const env = { PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production" };
const bounded = (file, args, options = {}) => exec(file, args, { cwd: root, env, timeout: 120_000, maxBuffer: 2 * 1024 * 1024, ...options });
/**
 * Where a failure happened, without its message: at most four line numbers of one module, innermost first, read
 * from the error's stack frames that name exactly that module's URL. Only the integers leave this function: never the
 * message, a frame's text, a path, an argument or a value.
 */
const moduleFrame = url => {
  const pattern = url.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`${pattern}:(\\d{1,6}):\\d{1,6}\\)?$`);
};
const SCRIPT_FRAME = moduleFrame(import.meta.url);
/** The Knowledge checks module's URL as that module reports it: only a local file URL of that name is accepted. */
assert.match(KNOWLEDGE_MODULE_URL, /^file:\/\/\/[^\s?#]*\/package-rbac-knowledge\.mjs$/, "The Knowledge checks module is a local file.");
const KNOWLEDGE_FRAME = moduleFrame(KNOWLEDGE_MODULE_URL);
function frameLines(error, pattern) {
  let stack = "";
  try { if (typeof error?.stack === "string") stack = error.stack; } catch { /* no location */ }
  const lines = [];
  for (const frame of stack.split("\n")) {
    if (lines.length === 4) break;
    if (!/^\s+at /.test(frame)) continue;
    const match = pattern.exec(frame.trimEnd()), line = match ? Number(match[1]) : 0;
    if (Number.isSafeInteger(line) && line > 0 && lines.at(-1) !== line) lines.push(line);
  }
  return lines;
}
/** This script's lines of a failure. */
const scriptLines = error => frameLines(error, SCRIPT_FRAME);
/** The lines of package-rbac-knowledge.mjs of a failure inside its checks: reported under the fixed name `knowledge`. */
const knowledgeLines = error => frameLines(error, KNOWLEDGE_FRAME);
/** The stage markers a step may report (see {@link mark}): fixed names, never data. */
const STAGES = new Set(["token-preconditions", "token-refusals-recipient", "token-refusals-revoke", "token-refusals-input", "token-refusals-agent-and-worker",
  "token-refusals-wrote-nothing", "token-issue-replaces-connected", "token-issue-replay-and-conflict", "token-repair-by-operator", "token-repair-replays",
  "token-new-authenticates", "token-new-replays-earlier-write", "token-revoke-connected", "token-revoke-replays", "token-late-replays", "token-audit",
  "token-records", "token-no-leak", "token-no-use-or-history"]);
/** The last stage the running step reached; each step starts without one. */
let stage = null;
const mark = name => { assert(STAGES.has(name), "Unknown stage marker."); stage = name; };
const located = (lines, knowledge, reached) => ` (script lines ${lines.length ? lines.join(" < ") : "unknown"}`
  + `${knowledge.length ? `; knowledge lines ${knowledge.join(" < ")}` : ""}; stage ${reached ?? "none"})`;
// Each step records its duration: the hosted runner is about twice as slow as a workstation and
// the job has a 25-minute limit, so the report shows where the time goes. A failed step also records
// where it failed (script line numbers, those of the Knowledge checks module and its last stage marker), never the error's text.
const step = async (name, action) => {
  process.stderr.write(`rbac acceptance: ${name}\n`);
  const started = performance.now(), outer = stage; stage = null;
  try {
    const value = await action(), ms = Math.round(performance.now() - started); stage = outer;
    steps.push({ name, ok: true, ms }); process.stderr.write(`rbac acceptance: ${name} done in ${ms} ms\n`); return value;
  } catch (error) {
    const safe = acceptanceError(error), at = scriptLines(error), knowledge = knowledgeLines(error), reached = stage; stage = outer;
    steps.push({ name, ok: false, ms: Math.round(performance.now() - started), error: safe, at, ...(knowledge.length ? { knowledgeAt: knowledge } : {}), stage: reached });
    process.stderr.write(`rbac acceptance: ${name} failed: ${safe}${located(at, knowledge, reached)}\n`);
    throw error;
  }
};
async function command(cli, args, extra = {}, body) {
  const child = spawn(process.execPath, [cli, ...args, ...directoryArgs], { cwd: root, env: { ...env, ...extra }, stdio: ["pipe", "pipe", "pipe"] }); children.add(child);
  let stdout = "", stderr = "", forced = false;
  const collect = (stream, chunk) => { if (stream === "stdout") stdout += chunk; else stderr += chunk; if (stdout.length + stderr.length > 65536) { forced = true; child.kill("SIGKILL"); } };
  child.stdout.on("data", chunk => collect("stdout", String(chunk))); child.stderr.on("data", chunk => collect("stderr", String(chunk)));
  const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 30_000);
  child.stdin.on("error", () => {}); child.stdin.end(body === undefined ? undefined : JSON.stringify(body));
  const code = await new Promise((accept, reject) => { child.once("error", reject); child.once("close", code => { clearTimeout(timer); children.delete(child); accept(code); }); });
  assert(!forced, "Finite CLI duration/output bound exceeded.");
  for (const secret of passwordNeedles) assert(!stdout.includes(secret) && !stderr.includes(secret), "Passwords must not appear in CLI output.");
  return { code, stdout, stderr };
}
async function json(cli, args, extra, body) {
  const result = await command(cli, args, extra, body);
  let code; try { code = JSON.parse(result.stderr).code; } catch { /* event or no error */ }
  assert.equal(result.code, 0, `Finite CLI failed (${code ?? "unclassified"}): ${args[0]} ${args[1] ?? ""}`);
  const value = JSON.parse(result.stdout); if (value.token) secretValues.add(value.token); return value;
}
/** A refused CLI call: exit code 1 and the JSON error body on the last line of stderr. `body` is its standard input, if any. */
async function refusal(cli, args, extra, body) {
  const result = await command(cli, args, extra, body);
  assert.equal(result.code, 1, `Expected a refusal: ${args[0]} ${args[1] ?? ""}`);
  return JSON.parse(result.stderr.trim().split("\n").at(-1));
}
/**
 * A CLI opening refused by the security fence: exit code 1 and, as the last stderr line, the
 * product's SecurityFenceError message for exactly that code ("<code>: Use protected offline auth
 * fence inspect, ..."); outside `auth fence` the CLI prints fence refusals as that text, not JSON.
 */
async function fenceRefusal(cli, args, code, extra, body) {
  const result = await command(cli, args, extra, body);
  assert.equal(result.code, 1, `Expected a fence refusal: ${args[0]} ${args[1] ?? ""}`);
  const last = result.stderr.trim().split("\n").at(-1);
  assert(last.startsWith(`${code}: Use protected offline auth fence inspect`), `${args[0]} must be refused with ${code}`);
}
/** The database and its WAL (a missing and an empty WAL are the same state), the witness and the upgrade plan file, each by its bytes. */
async function sourceFiles(directory = directoryArgs[1]) {
  const read = async path => { try { return await readFile(path); } catch (error) { if (error.code === "ENOENT") return null; throw error; } };
  const wal = await read(join(directory, "state.sqlite3-wal")), witness = await read(join(directory, "state.sqlite3.security", "witness.json"));
  const plan = await read(join(directory, "state.sqlite3.upgrade", "plan.json"));
  return { database: digest(await readFile(join(directory, "state.sqlite3"))), wal: wal && wal.length ? digest(wal) : "empty",
    witness: witness ? digest(witness) : "missing", plan: plan ? digest(plan) : "missing" };
}
/**
 * D3-3b: the removed identity command's one refusal (`IDENTITY_REMOVED` of src/cli/help.ts), answered for every
 * subcommand before any path, lock, store, socket or network request. Spelled here, as the package is checked from outside.
 */
const IDENTITY_REMOVED = "The identity command was removed. Use projects create --name NAME for a project, and the account, role and admin-role commands for accounts and roles.";
/** An `identity …` call of `cli`: exit 1, nothing on stdout, and exactly the removal as the last stderr line. */
async function identityRemoved(cli, args, extra, label = `identity ${args[1] ?? ""}`) {
  assert.equal(args[0], "identity");
  const result = await command(cli, args, extra);
  assert.equal(result.code, 1, `${label} is refused`); assert.equal(result.stdout, "", `${label} prints nothing on stdout`);
  assert.equal(result.stderr.trim().split("\n").at(-1), IDENTITY_REMOVED, `${label} is refused as the removed identity command`);
}
/**
 * The answer of projects create with a repository (D3-3b): a new active project named `name` at revision 1 and its one
 * registration, which takes the project's name, has its parent from creation, a stamped mapping version and an ID of
 * its own. Returns the registration ID.
 */
function projectWithRegistration(created, name) {
  assert.deepEqual(Object.keys(created).sort(), ["project", "registration"], `${name}: create answers { project, registration }`);
  const { project, registration } = created;
  assert.deepEqual(project, { projectId: project.projectId, name, status: "active", revision: 1 }, `${name}: a new active project`);
  assert.deepEqual(Object.keys(registration ?? {}).sort(), ["mappingVersion", "name", "port", "projectId", "registrationId"], `${name}: a registration summary`);
  assert.deepEqual([registration.projectId, registration.name], [project.projectId, name], `${name}: the registration's parent from creation, under the project's name`);
  assert(Number.isSafeInteger(registration.mappingVersion) && registration.mappingVersion > 0, `${name}: a stamped mapping version`);
  assert.equal(typeof registration.registrationId, "string"); assert.notEqual(registration.registrationId, project.projectId, `${name}: distinct project and registration IDs`);
  return registration.registrationId;
}
const UPGRADE_REQUIRED = { code: "upgrade_required", error: "upgrade_required: This database requires an explicit offline upgrade before ordinary access. Next step: upgrade inspect.",
  nextStep: "upgrade inspect", state: "upgrade_needed" };
/** Whether anything accepts a connection on the loopback port: true, or false only for a refused connection; any other error fails the step. */
const accepting = port => new Promise((accept, reject) => { const socket = createConnection({ port, host: "127.0.0.1" });
  socket.once("connect", () => { socket.destroy(); accept(true); }); socket.once("error", error => error.code === "ECONNREFUSED" ? accept(false) : reject(error)); });
/** The operation that decides on nothing but the credential. */
const sessionURL = () => endpoint + "/api/operations/session.describe";
/** One POST to `url` with a bearer, or without a credential: an unbound tool list for `mcpURL`, an empty input otherwise. */
const bearerProbe = (url, token) => fetch(url, { method: "POST", headers: { "Content-Type": "application/json", ...(url === mcpURL ? { Accept: "application/json, text/event-stream" } : {}),
  ...(token ? { Authorization: `Bearer ${token}` } : {}) }, body: url === mcpURL ? JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) : "{}" });
/** The origin of the MCP listener, whose removed address `/mcp` answers 410. */
const mcpListener = () => new URL(mcpURL).origin;
/** Why a running token-mode controller refuses a bearer: another installation token is checked and fails, any other class is not accepted at all. */
const tokenModeRefusal = token => token.startsWith("wsi_") ? "invalid_credential" : "credential_not_accepted_here";
/**
 * The product's authentication refusal of a bearer credential on {@link sessionURL} or `mcpURL`: status 401 with
 * exactly the operations refusal `reason`. The removed `/mcp` says nothing about the same credential. A request that
 * does not reach the product throws, and any other status or body fails the step.
 */
async function credentialRejected(url, token, reason, message = "A revoked or pre-upgrade credential must be rejected by authentication") {
  const response = await bearerProbe(url, token), text = await response.text();
  assert.equal(response.status, 401, `${message} (${url}).`);
  assert.deepEqual(JSON.parse(text), operationRefusal(reason), "The refusal is the operation's own.");
  if (url === mcpURL) await removedMcpRequest(mcpListener(), { credential: token });
}
/**
 * The retired legacy knowledge route for one bearer (D3-3b): the fixed 404 not_found for every credential, valid,
 * revoked or pre-upgrade, because an unknown path is answered before any credential is read. The request is the one that
 * archived a project before D3-3b, with the project's stored revision and a key: the project keeps its status and
 * revision and no legacy idempotency record is retained. That the credential itself is refused is shown by the
 * surfaces that still authenticate it (`credentialRejected`, the operations surfaces).
 */
async function knowledgeRouteRetired(token, projectId) {
  const read = () => observe(db => ({ project: db.prepare("SELECT status, revision FROM knowledge_projects WHERE id=?").get(projectId),
    legacy: db.prepare("SELECT count(*) n FROM knowledge_idempotency WHERE idempotency_key=?").get("installed-retired-knowledge-route").n }));
  const before = read();
  assert.equal(before.project?.status, "active", "The retired route's probe names an active project.");
  const input = { projectId, idempotencyKey: "installed-retired-knowledge-route", expectedRevision: before.project.revision };
  const retired = await cookieJar().call("/api/knowledge", { operation: "archive_project", input }, { Authorization: `Bearer ${token}` });
  assert.deepEqual([retired.status, retired.body], [404, UNKNOWN_API_PATH], "The legacy knowledge route is retired for every bearer.");
  assert.deepEqual(read(), { ...before, legacy: 0 }, "The retired route archived nothing and retained no legacy record.");
}
/** One request to the legacy `/api/knowledge` envelope with `secret` as bearer (none in open mode): status and body only. */
const legacyKnowledgeCall = secret => async (operation, input) => {
  const { status, body } = await cookieJar().call("/api/knowledge", { operation, input }, secret ? { Authorization: `Bearer ${secret}` } : {});
  return { status, body };
};
/** An ephemeral loopback port the kernel just released, other than each one in `excluded`; at most eight draws. */
async function freePort(excluded = []) {
  const draw = () => new Promise((accept, reject) => { const server = createServer(); server.once("error", reject); server.listen(0, "127.0.0.1", () => { const port = server.address().port; server.close(error => error ? reject(error) : accept(port)); }); });
  for (let attempt = 0; attempt < 8; attempt += 1) { const port = await draw(); if (!excluded.includes(port)) return port; }
  assert.fail("No distinct ephemeral port within eight draws.");
}
async function wait(read, milliseconds = 20_000) {
  const end = Date.now() + milliseconds;
  while (Date.now() < end) { const value = await read(); if (value) return value; await new Promise(accept => setTimeout(accept, 30)); }
  throw new Error("Finite fixture condition timed out.");
}
async function stop() {
  await Promise.allSettled(clients.splice(0).map(client => client.close()));
  if (!controller) return;
  const child = controller; controller = undefined;
  if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  await wait(() => child.exitCode !== null || child.signalCode !== null, 15_000);
  children.delete(child); assert.equal(child.exitCode, 0, "Packaged controller must drain and exit normally.");
}
const observe = read => { const database = new native.Database(join(directoryArgs[1], "state.sqlite3"), { readonly: true }); try { return read(database); } finally { database.close(); } };
/** The trusted fixture preload that arms one test-only fence fault in an installed CLI process (S1-3). */
const FENCE_FAULT = pathToFileURL(join(import.meta.dirname, "package-installed-fence-fault.mjs")).href;
/**
 * Node arguments that run the installed CLI `cli` itself as the entry point with the fault preloaded. The
 * fixture-only argument right after the entry point is removed by the preload before the CLI parses its own.
 */
const faultedNodeArgs = (cli, packageRoot, fault, args) =>
  ["--import", FENCE_FAULT, cli, `--wtc-fixture-fence-fault=${JSON.stringify({ ...fault, packageRoot })}`, ...args];
/** The fence's witness: its private file, and the payload it holds. */
const witnessFile = () => join(directoryArgs[1], "state.sqlite3.security", "witness.json");
const witnessPayload = async () => JSON.parse(await readFile(witnessFile(), "utf8")).payload;
/** What stays the same across ordinary checkpoints of one installation: format, binding, installation and file. */
const witnessIdentity = value => ({ format: value.format, binding: value.binding, installation: value.installation, file: value.file, state: value.state });
/** The database's committed checkpoint epoch, read by a read-only connection. */
const checkpointEpoch = () => observe(db => db.prepare("SELECT epoch FROM security_checkpoint WHERE singleton=1").get().epoch);
/** The witness classification an inspection reports, without its other fields. */
const classification = inspected => ({ phase: inspected.witness?.phase, reason: inspected.witness?.reason, recovery: inspected.witness?.recovery });
/** The lines the fault preload appended, one per fault step that actually ran, without the process id. */
async function faultEvidence(path) {
  let text; try { text = await readFile(path, "utf8"); } catch (error) { if (error.code === "ENOENT") return []; throw error; }
  return text.trim().split("\n").filter(Boolean).map(line => { const { pid, ...entry } = JSON.parse(line); assert.equal(typeof pid, "number"); return entry; });
}
/** Every credential, grant and the authentication settings row: what an ordinary recovery must leave as it was. */
const authorityState = () => observe(db => ({
  settings: db.prepare("SELECT value_json, updated_at FROM controller_settings WHERE key='authentication'").get(),
  principals: db.prepare("SELECT id, kind, status FROM remote_principals ORDER BY id").all(),
  credentials: db.prepare("SELECT id, kind, status FROM principal_credentials ORDER BY id").all(),
  grants: db.prepare("SELECT * FROM knowledge_project_grants ORDER BY principal_id, project_id").all(),
  accountGrants: db.prepare("SELECT * FROM account_grants ORDER BY account_id, role, scope_kind, project_id").all(),
}));
/** One operation through the private admin socket as the local operator, with optional headers. */
const socketOperation = (operation, body, headers = {}) => new Promise((accept, reject) => {
  const call = httpRequest({ socketPath: join(directoryArgs[3], "admin.sock"), path: `/api/operations/${operation}`, method: "POST", headers: { "Content-Type": "application/json", ...headers } }, response => {
    const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
    response.on("end", () => { try { accept({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) }); } catch (error) { reject(error); } });
  });
  call.setTimeout(15_000, () => call.destroy(new Error("Operations socket deadline"))); call.on("error", reject); call.end(JSON.stringify(body));
});
/** Ends the running controller by SIGKILL through its own handle (the fixture's own child only). */
async function killController() {
  await Promise.allSettled(clients.splice(0).map(client => client.close()));
  const child = controller; controller = undefined;
  assert(child && child.exitCode === null && child.signalCode === null, "The controller to kill is still running.");
  assert(child.kill("SIGKILL"));
  await wait(() => child.exitCode !== null || child.signalCode !== null, 15_000);
  children.delete(child); assert.equal(child.signalCode, "SIGKILL");
}
/** One offline installed CLI command with the fault preloaded; returns how it ended and its bounded output. */
async function faultedCommand(fault, args) {
  const child = spawn(process.execPath, faultedNodeArgs(currentCli, currentRoot, fault, [...args, ...directoryArgs]), { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let stdout = "", stderr = "", forced = false;
  child.stdout.on("data", chunk => { stdout = (stdout + chunk).slice(-65536); }); child.stderr.on("data", chunk => { stderr = (stderr + chunk).slice(-65536); });
  const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 30_000);
  const ended = await new Promise((accept, reject) => { child.once("error", reject); child.once("close", (code, signal) => accept({ code, signal })); });
  clearTimeout(timer); children.delete(child);
  assert(!forced, "The faulted command ended within its deadline.");
  for (const secret of passwordNeedles) assert(!stdout.includes(secret) && !stderr.includes(secret));
  return { ...ended, stdout, stderr };
}
let currentCli, currentRoot, endpoint, mcpURL, workerPort, workerCa;
/**
 * The controller's output is kept per stream and bounded: the last OUTPUT_WINDOW characters of stdout and of stderr.
 * Every chunk is scanned whole, with the last OUTPUT_CARRY characters of the same stream before it, so a value split
 * across chunks is found and nothing is skipped when a chunk is larger than the window. Every needle (a delivered token
 * is 105 characters, its secret part 64) is far shorter than the carry. The output is never printed.
 */
const OUTPUT_WINDOW = 65536, OUTPUT_CARRY = 4096;
/** Whether the latest controller's retained stdout or stderr window holds `needle`. */
let controllerOutputHolds = () => false;
/**
 * D3-1c: every agent token account.token_issue delivered, and its 64-hex secret part. None may reach the controller's
 * output, the database (or a copy of it), a retained record, an audit row or the report.
 */
const tokenNeedles = new Set();
let controllerTokenLeak = false;
/** D3-1d: whether any controller's output, scanned chunk by chunk, ever held a fixture password (see passwordNeedles). */
let controllerPasswordLeak = false;
/**
 * D1c-2: every coordination secret the fixture received (the unix operator file, an MCP `Mcp-Session-Id` handle) and
 * its 64-hex part. None may reach CLI output, the controller's output, the database or its WAL, a retained record, an
 * audit row or the report; no assertion message names one.
 */
const coordinationNeedles = new Set();
let controllerCoordinationLeak = false;
/** D1c-2 evidence: fixed labels, outcomes and reasons only, never a secret or a session ID. */
const coordinationEvidence = { unix: [], mcp: [], leaks: [] };
/** The issued secret form `wcs_<session ID>_<64 hex>`; the session ID is the first group. */
const COORDINATION_SECRET = /^wcs_([0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})_[0-9a-f]{64}$/;
/** The stored deadlines of docs/auth-phase-p-sessions-plan.md as the schema-59 table enforces them, in milliseconds. */
const COORDINATION_MS = Object.freeze({ firstUse: 120_000, idle: 3_600_000, lifetime: 28_800_000, receipt: 120_000 });
/** Records a delivered coordination secret as a needle and returns its session ID; refuses any other form without naming it. */
function coordinationSecret(value, label) {
  const match = typeof value === "string" ? COORDINATION_SECRET.exec(value) : null;
  assert(match, `${label}: the delivered coordination secret has the issued form`);
  coordinationNeedles.add(value); coordinationNeedles.add(value.slice(-64)); secretValues.add(value);
  return match[1];
}
/** One stored coordination session by ID, or null: the binding and the deadlines, never the verifier. */
const coordinationRow = id => observe(db => db.prepare(`SELECT id, generation, installation_id, mode, policy_generation, listener, actor_kind, account_id,
  path, credential_id, created_at, first_used_at, last_activity_at, expires_at, closed_at, retain_until FROM coordination_sessions WHERE id=?`).get(id) ?? null);
/**
 * The row once the last bound request's settlement record has landed: a qualifying request records its use again after
 * its response was written, so the caller may see its answer first. Two reads a quarter second apart must agree.
 */
async function quietRow(id) {
  let last = JSON.stringify(coordinationRow(id));
  return wait(async () => {
    await new Promise(accept => setTimeout(accept, 250));
    const next = coordinationRow(id), text = JSON.stringify(next), same = next !== null && text === last;
    last = text; return same ? next : null;
  });
}
const checkpointInstallation = () => observe(db => db.prepare("SELECT installation FROM security_checkpoint WHERE singleton=1").get().installation);
/** The accepted binding path of an MCP session in each mode, as the table records it. */
const MCP_COORDINATION_PATH = Object.freeze({ open: "anonymous_installation", token: "installation_token", "better-auth": "agent_token" });
/**
 * No coordination secret, nor its 64-hex part, in the database file or its WAL, a retained record or audit row, the
 * given CLI outputs or the controller's output (scanned whole, and the latest retained windows).
 */
async function assertNoCoordinationLeak(label, outputs = []) {
  assert(coordinationNeedles.size > 0, `${label}: coordination secrets were delivered`);
  for (const name of ["state.sqlite3", "state.sqlite3-wal"]) {
    let bytes; try { bytes = await readFile(join(directoryArgs[1], name)); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
    const text = bytes.toString("latin1");
    for (const needle of coordinationNeedles) assert(!text.includes(needle), `${label}: ${name} holds no coordination secret`);
  }
  const rows = observe(db => JSON.stringify([db.prepare("SELECT * FROM operation_idempotency").all(), db.prepare("SELECT * FROM controller_audit_events").all()]));
  for (const needle of coordinationNeedles) assert(!rows.includes(needle), `${label}: no retained record or audit row holds a coordination secret`);
  for (const text of outputs) for (const needle of coordinationNeedles) assert(!text.includes(needle), `${label}: no CLI output holds a coordination secret`);
  assert(!controllerCoordinationLeak, `${label}: the controller wrote no coordination secret`);
  for (const needle of coordinationNeedles) assert(!controllerOutputHolds(needle), `${label}: the controller's output holds no coordination secret`);
  coordinationEvidence.leaks.push({ label, places: ["state.sqlite3", "state.sqlite3-wal", "operation_idempotency", "controller_audit_events", "CLI output", "controller output"], found: 0 });
}
/**
 * The real Git repositories of the fixture (set while seeding): the linked registration's repository (`main`) with one
 * linked worktree (`feature`, dirty), and the neighbouring registration's repository. `projectId` and `neighbourProjectId`
 * are their parent projects in both lanes: in the fresh lane from projects attach (D3-3b), after an upgrade from the
 * operator's accepted links of the released runtime links. `upgradeLinks` is true only in the released-baseline lane,
 * whose upgrade inspect reviews those links.
 */
let repositories = null;
/** Every caller and surface that read the real repositories, and whether it was permitted. */
const repositoryEvidence = [];
/** D3-1e: every caller that exercised the project resources on /mcp/operations, and every caller that probed the removed address /mcp. */
const resourceEvidence = [], removedAddressEvidence = [];
/**
 * D3-1e (#28), D3-3b, D3-7, D3-8a, D3-8b, D3-9 and D3-10: the removed client routes and the operations that replace them. Each route is a terminal 404,
 * answered after the fixed cookie, credential and boundary refusals and before admission or any
 * handler, whatever else the request carries. With a provider session it is the authentication boundary's 401 for an
 * unknown route, and in better-auth an installation bearer is the fixed 401 for a credential of another mode. None
 * falls back to another route or returns its old DTO. Each body is the request that wrote before D3-3b and names
 * nothing the fixture holds, so even a route that wrongly survived could create, detach or archive nothing real.
 */
const RETIRED_CLIENT_ROUTES = Object.freeze([
  { path: "/api/identity", method: "GET", replacement: "session.describe" },
  { path: "/api/runtime/read", method: "POST", body: { operation: "list-projects" }, replacement: "project.list" },
  { path: "/api/projects", method: "POST", body: { name: "Retired route registration", repositoryPath: "/nonexistent/retired-route", port: 1025, launchPreset: "none" },
    replacement: "project.create" },
  { path: "/api/projects/installed-retired-registration", method: "DELETE", replacement: "registration.detach" },
  { path: "/api/identity/admin", method: "POST", body: { action: "create-knowledge-project", name: "Retired route project" }, replacement: "project.create" },
  { path: "/api/knowledge", method: "POST", body: { operation: "archive_project", input: { projectId: "installed-retired-project", expectedRevision: 1 } },
    replacement: "project.archive, project.restore, registration.attach and the Knowledge operations" },
  // D3-7: the test runs, their history and the queue setting, over the cookie, the token and the installation routes.
  { path: "/api/runtime/tests", method: "POST", body: { operation: "run", projectId: "installed-retired-registration", worktreePath: "/nonexistent/retired-route", presetId: "node:test" },
    replacement: "the test_run and test_queue operations" },
  { path: "/api/settings/test-queue", method: "POST", body: { limit: 2 }, replacement: "test_queue.set" },
  { path: "/api/projects/installed-retired-registration/tests", method: "GET", replacement: "test_preset.list and test_run.history_list" },
  { path: "/api/projects/installed-retired-registration/test-runs", method: "POST", body: { worktreePath: "/nonexistent/retired-route", presetId: "node:test" }, replacement: "test_run.enqueue" },
  { path: "/api/projects/installed-retired-registration/test-metrics", method: "GET", replacement: "test_run.metrics" },
  { path: "/api/projects/installed-retired-registration/test-run-comparison", method: "GET", replacement: "test_run.compare" },
  { path: "/api/test-runs/installed-retired-run", method: "GET", replacement: "test_run.read and test_run.logs" },
  { path: "/api/test-runs/installed-retired-run/cancel", method: "POST", body: {}, replacement: "test_run.cancel" },
  // D3-8a: storage, the server limit, MCP diagnostics, directory browsing and Godot Web.
  { path: "/api/mcp/diagnostics", method: "GET", replacement: "diagnostics.mcp" },
  { path: "/api/directories", method: "GET", replacement: "directory.browse" },
  { path: "/api/settings/capacity", method: "POST", body: { enabled: false, limit: 2 }, replacement: "capacity.set" },
  { path: "/api/projects/installed-retired-registration/godot-web", method: "GET", replacement: "godot_web.status and godot_web.configure" },
  { path: "/api/projects/installed-retired-registration/godot-web/rebuild", method: "POST", body: {}, replacement: "godot_web.rebuild" },
  { path: "/api/projects/installed-retired-registration/storage/refresh", method: "POST", body: { worktreePath: "/nonexistent/retired-route" }, replacement: "storage.refresh" },
  { path: "/api/projects/installed-retired-registration/storage/cache", method: "DELETE", replacement: "storage.cache_delete" },
  // D3-8b: the dashboard snapshot, its live part, the metadata refresh and the old event stream.
  { path: "/api/dashboard", method: "GET", replacement: "project.list, project.status and the other reads" },
  { path: "/api/dashboard/live", method: "GET", replacement: "runtime.metrics, capacity.read, test_queue.read and events.subscribe" },
  { path: "/api/projects/installed-retired-registration/metadata/refresh", method: "POST", body: {}, replacement: "project.worktrees and test_preset.list" },
  { path: "/api/events", method: "GET", replacement: "events.subscribe" },
  // D3-9: the Vault route with its owner proof and agent grants.
  { path: "/api/dev-vault", method: "POST", body: { command: { operation: "list", projectId: "installed-retired-registration" } }, replacement: "the vault operations" },
  // D3-10: the export schedules of a user.
  { path: "/api/user-backups", method: "POST", body: { action: "list" }, replacement: "the user_backup operations" },
  // D3-11: the copies of the whole installation.
  { path: "/api/backups", method: "POST", body: { action: "create", idempotencyKey: "installed-retired-copy" }, replacement: "the backup operations" },
]);
/** The whole answer of a removed route: no field of the old identity or runtime-read DTO, no other route's answer. */
const RETIRED_ROUTE_ANSWERS = Object.freeze({ 404: UNKNOWN_API_PATH, 401: Object.freeze({ code: "invalid_credential" }) });
/** Every probe of a removed route: label, mode, credential class and status only, never a credential or a body. */
const retiredRouteEvidence = [];
/** A plain HTTP client of the removed routes with exactly one credential header, or none. */
const plainRouteCall = secret => async (path, method, body) => {
  const reply = await fetch(endpoint + path, { method, headers: { ...(body === undefined ? {} : { "Content-Type": "application/json" }), ...(secret ? { Authorization: `Bearer ${secret}` } : {}) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  return { status: reply.status, text: await reply.text() };
};
/**
 * The same probes through a cookie jar: its provider session (and the jar's fixed Host and Origin) and nothing else.
 * GET and DELETE carry no body, as through plainRouteCall: Node's HTTP client sends a DELETE unchunked and without a
 * Content-Length, so a `{}` body would arrive unframed after the request and break the connection.
 */
const BODYLESS_ROUTE_METHODS = new Set(["GET", "DELETE"]);
const cookieRouteCall = jar => async (path, method, body) => {
  assert(!BODYLESS_ROUTE_METHODS.has(method) || body === undefined, `${method} ${path}: a bodyless probe declares no body`);
  const reply = await jar.call(path, BODYLESS_ROUTE_METHODS.has(method) ? undefined : body ?? {}, {}, method);
  return { status: reply.status, text: JSON.stringify(reply.body) };
};
/** The status of a removed route for one credential class in `mode`: the fixed 401s, otherwise the retirement's 404. */
const retiredRouteStatus = (mode, credential) => credential === "provider_session" || (mode === "better-auth" && credential === "installation_token") ? 401 : 404;
async function retiredClientRoutes(label, mode, credential, call) {
  const expected = retiredRouteStatus(mode, credential), projects = () => observe(db => db.prepare("SELECT count(*) n FROM knowledge_projects").get().n);
  const before = projects();
  for (const route of RETIRED_CLIENT_ROUTES) {
    const reply = await call(route.path, route.method, route.body);
    assert.equal(reply.status, expected, `${label}: ${route.method} ${route.path} is removed`);
    let parsed;
    try { parsed = JSON.parse(reply.text); } catch { assert.fail(`${label}: ${route.path} answers JSON`); }
    assert.deepEqual(parsed, RETIRED_ROUTE_ANSWERS[expected], `${label}: ${route.path} answers only the refusal`);
    retiredRouteEvidence.push({ label, mode, path: route.path, method: route.method, credential, status: reply.status });
  }
  assert.equal(projects(), before, `${label}: the removed routes created no project`);
}
/**
 * Each packaged controller that exited before readiness: its exit code and `address_in_use` or `other`, read from
 * its retained output. Never its text, a path, a port or a secret; a failed start is not retried.
 */
const startExits = [];
/** Writes the worker listener's configuration on a new `workerPort`; `exposure` replaces fields of the loopback listener. */
async function workerListenerConfig(excluded, exposure = {}) {
  const key = join(root, "worker.key"), cert = join(root, "worker.crt"), config = join(root, "worker-listener.json");
  if (!workerCa) {
    await bounded("openssl", ["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", cert,
      "-days", "1", "-subj", "/CN=127.0.0.1", "-addext", "subjectAltName=IP:127.0.0.1"]);
    workerCa = await readFile(cert);
  }
  workerPort = await freePort(excluded);
  await writeFile(config, JSON.stringify({ version: 1, listener: { host: "127.0.0.1", port: workerPort, keyFile: key, certFile: cert, ...exposure } }));
  return config;
}
/**
 * Starts the controller: the installed CLI itself as the Node entry point. With `fault`, the same entry
 * point and arguments run with the trusted fixture preload package-installed-fence-fault.mjs, which arms
 * one test-only security-fence fault in that process only; see there. `exposure` is of {@link workerListenerConfig}.
 */
async function start(cli = currentCli, assets = currentRoot, fault, options = [], exposure) {
  // The fixture's own three listeners never share a port: each later draw excludes the earlier ones.
  const port = await freePort(), mcpPort = await freePort([port]); endpoint = `http://127.0.0.1:${port}`; mcpURL = `http://127.0.0.1:${mcpPort}/mcp/operations`;
  const workerArgs = [];
  if (cli === currentCli) {
    workerArgs.push("--remote-verification-config", await workerListenerConfig([port, mcpPort], exposure));
  }
  const args = ["start", ...directoryArgs, ...workerArgs, "--service-mode", "--host", "127.0.0.1", "--port", String(port), "--mcp-port", String(mcpPort),
    "--public-url", origin, "--web-root", join(assets, "out"), "--no-open", ...options];
  const child = spawn(process.execPath, fault ? faultedNodeArgs(cli, assets, fault, args) : [cli, ...args], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
  controller = child; children.add(child);
  const closed = new Promise(accept => child.once("close", accept));
  // Each stream is scanned on its own: every byte of every chunk, against the delivered agent tokens and the fixture
  // credentials known at that moment. A token delivered later is checked against the retained windows by delivered().
  const tails = { stdout: "", stderr: "" };
  let credentialSeen = false;
  for (const name of ["stdout", "stderr"]) {
    child[name].setEncoding("utf8");
    child[name].on("data", chunk => {
      const scanned = tails[name].slice(-OUTPUT_CARRY) + chunk;
      tails[name] = (tails[name] + chunk).slice(-OUTPUT_WINDOW);
      for (const needle of tokenNeedles) if (scanned.includes(needle)) controllerTokenLeak = true;
      for (const needle of coordinationNeedles) if (scanned.includes(needle)) controllerCoordinationLeak = true;
      for (const needle of passwordNeedles) if (scanned.includes(needle)) controllerPasswordLeak = true;
      for (const value of secretValues) if (scanned.includes(value)) credentialSeen = true;
    });
  }
  const holds = needle => tails.stdout.includes(needle) || tails.stderr.includes(needle);
  controllerOutputHolds = holds;
  await wait(async () => {
    if (child.exitCode !== null) {
      // Wait briefly for the last output, then record only the exit code and a fixed classification, never the text.
      await Promise.race([closed, new Promise(accept => setTimeout(accept, 1_000))]);
      startExits.push({ code: child.exitCode, cause: /\bEADDRINUSE\b/.test(tails.stdout + tails.stderr) ? "address_in_use" : "other" });
    }
    assert.equal(child.exitCode, null, "Packaged controller exited before readiness.");
    try { const access = JSON.parse(await readFile(join(directoryArgs[3], "service-access.json"), "utf8")); return access.pid === child.pid; } catch { return false; } });
  assert(!credentialSeen, "No fixture credentials in controller output.");
  for (const value of secretValues) assert(!holds(value), "No fixture credentials in controller output.");
}
/** Gate module evaluation on stdin EOF so the parent closes the pipe before the CLI can write.
 * The real packaged entry point and native descriptors are used, with a 15s process deadline.
 */
async function closedSessionOutput(path, closedStderr) {
  const gate = "data:text/javascript," + encodeURIComponent("await new Promise(resolve => { process.stdin.once('end', resolve); process.stdin.resume(); });");
  const child = spawn(process.execPath, ["--import", gate, currentCli, "session", "describe", ...directoryArgs], {
    cwd: root, env, stdio: ["pipe", "pipe", "pipe"],
  });
  children.add(child);
  let stderr = "", forced = false;
  const timer = setTimeout(() => { forced = true; child.kill("SIGKILL"); }, 15_000);
  const result = new Promise((accept, reject) => {
    child.once("error", reject); child.once("close", (code, signal) => accept({ code, signal }));
  });
  try {
    if (!closedStderr) child.stderr.on("data", chunk => {
      stderr += chunk;
      if (stderr.length > 65536) { forced = true; child.kill("SIGKILL"); }
    });
    const close = stream => new Promise(accept => { stream.once("close", accept); stream.destroy(); });
    await close(child.stdout);
    if (closedStderr) await close(child.stderr);
    child.stdin.on("error", () => {}); child.stdin.end();
    const { code, signal } = await result;
    assert(!forced, `${path}: closed output must finish within 15s`); assert.equal(signal, null);
    assert.equal(code, 1, `${path}: closed output must exit 1`);
    assert(!/(?:^|\n)\s+at |node:internal|Unhandled ['"]error['"] event/.test(stderr), `${path}: no unhandled-error stack`);
    if (closedStderr) assert.equal(stderr, "");
    else assert.deepEqual(JSON.parse(stderr.trim().split("\n").at(-1)), {
      error: { category: "unavailable", status: 503, reason: "output_unavailable", retry: "none", effect: null },
    });
    if (path === "offline") {
      assert(!existsSync(join(directoryArgs[3], "controller.lock")), "Offline cleanup removes the controller lock before process close");
      assert(!existsSync(join(directoryArgs[1], "state.sqlite3.owner.lock")), "Offline cleanup removes the database owner lock");
      const database = new native.Database(join(directoryArgs[1], "state.sqlite3"));
      try { database.prepare("BEGIN IMMEDIATE").run(); database.prepare("ROLLBACK").run(); } finally { database.close(); }
      // A second ordinary CLI opening also verifies store/fence admission after the failed write.
      const reopened = await json(currentCli, ["session", "describe"]); assert.equal(reopened.listener, "offline");
    }
  } finally { clearTimeout(timer); children.delete(child); if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL"); }
}

/** `secret`: this mode's accepted network bearer (none in open mode), for the cross-listener presentations of the coordination step. */
async function operationSocket(mode, secret) {
  return step(`operations-unix-${mode}`, async () => {
    const callSocket = headers => new Promise((accept, reject) => {
      const call = httpRequest({ socketPath: join(directoryArgs[3], "admin.sock"), path: "/api/operations/session.describe", method: "POST", headers: { "Content-Type": "application/json", ...headers } }, response => {
        const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => { try { accept({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) }); } catch (error) { reject(error); } });
      });
      call.setTimeout(10_000, () => call.destroy(new Error("Operations socket deadline"))); call.on("error", reject); call.end("{}");
    });
    const denied = await callSocket({ Authorization: `Bearer ${storedCredential}` });
    assert.equal(denied.status, 401); assert.deepEqual(denied.body, operationRefusal("credential_on_local_listener"));
    for (const [headers, reason] of [[{ Origin: origin }, "browser_headers_on_unix"], [{ Cookie: "__Secure-wtc.session_token=invalid" }, "provider_cookie_not_supported"]]) {
      const reply = await callSocket(headers); assert.equal(reply.status, 401); assert.deepEqual(reply.body, operationRefusal(reason));
    }
    const reply = await callSocket({});
    assert.equal(reply.status, 200); assert.equal(reply.body.actor.kind, "operator"); assert.equal(reply.body.listener, "unix"); assert.equal(reply.body.mode, mode);
    const success = await command(currentCli, ["session", "describe"]);
    assert.equal(success.code, 0); assert.equal(success.stdout, `${JSON.stringify(reply.body, null, 2)}\n`);
    // D2a through the private socket: the operator lists every project; the CLI prints the same released DTO.
    const ids = observe(db => db.prepare("SELECT id FROM knowledge_projects ORDER BY id").all().map(row => row.id));
    const projects = await json(currentCli, ["projects", "list", "--limit", "100"]);
    assert.deepEqual(projects.items.filter(item => item.projectId !== null).map(item => item.projectId), ids);
    const projectStatus = await json(currentCli, ["projects", "status", ids[0]]); assert.equal(projectStatus.projectId, ids[0]); assert.equal(projectStatus.writable, true);
    const projectWorktrees = await json(currentCli, ["projects", "worktrees", ids[0]]); assert.equal(projectWorktrees.projectId, ids[0]);
    assert.deepEqual(await refusal(currentCli, ["projects", "status", "missing-project"]), operationRefusal("resource_not_found", "not_found", 404, "none"));
    // D3-3c: the operator's bounded wait through the private socket; the CLI prints the released answer.
    await projectWaits(`cli-socket/${mode}`, cliWait, ids[0], { visible: true, invalid: true });
    // D2b-2 through the private socket: the operator writes a thread with a key and replays it; the CLI replays the same DTO.
    const thread = { projectId: ids[0], title: `Installed unix ${mode} thread`, body: "Written through the private socket." }, threadKey = `installed-unix-${mode}`;
    const writeThread = () => new Promise((accept, reject) => {
      const call = httpRequest({ socketPath: join(directoryArgs[3], "admin.sock"), path: "/api/operations/knowledge.create_thread", method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": threadKey } }, response => {
        const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => { try { accept({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) }); } catch (error) { reject(error); } });
      });
      call.setTimeout(10_000, () => call.destroy(new Error("Operations socket deadline"))); call.on("error", reject); call.end(JSON.stringify(thread));
    });
    const written = await writeThread();
    // S2: the private socket's write is the reserved operator's, by local_socket, whatever the mode.
    assert.equal(written.status, 200); assert.equal(written.body.thread.title, thread.title);
    assertThreadAuthor(`unix/${mode}`, written.body.thread, OPERATOR, "local_socket");
    assert.deepEqual(await writeThread(), written);
    assert.deepEqual(await json(currentCli, ["knowledge", "threads", "create", "--project", thread.projectId, "--title", thread.title, "--body", thread.body, "--idempotency-key", threadKey]), written.body);
    assert.equal(observe(db => db.prepare("SELECT count(*) AS n FROM knowledge_threads WHERE title=?").get(thread.title).n), 1);
    assertThreadAuthor(`unix/${mode} replayed by the socket and the connected CLI`, written.body.thread, OPERATOR, "local_socket");
    // The connected CLI's own keyed write goes through the same socket: the same author and method, and the raw socket replays it.
    const cliInput = { projectId: thread.projectId, title: `Installed CLI socket ${mode} thread`, body: "Written by the CLI through the private socket." }, cliKey = `installed-cli-socket-${mode}`;
    const cliThread = ["knowledge", "threads", "create", "--project", cliInput.projectId, "--title", cliInput.title, "--body", cliInput.body, "--idempotency-key", cliKey];
    const cliWritten = await json(currentCli, cliThread);
    assert.equal(cliWritten.thread.title, cliInput.title);
    assertThreadAuthor(`cli-socket/${mode}`, cliWritten.thread, OPERATOR, "local_socket");
    assert.deepEqual(await json(currentCli, cliThread), cliWritten, "The connected CLI replays its keyed write.");
    assert.deepEqual(await socketOperation("knowledge.create_thread", cliInput, { "Idempotency-Key": cliKey }), { status: 200, body: cliWritten }, "The socket replays the CLI's keyed write.");
    assertThreadAuthor(`cli-socket/${mode} replayed by the CLI and the socket`, cliWritten.thread, OPERATOR, "local_socket");
    // D3-2b: the generic Knowledge content command on the same socket, with this mode's network credential in its
    // environment, which it never reads: the operator's by local_socket.
    await knowledgeChecks.socket(`cli-socket/${mode}`, mode, thread.projectId, secret ? { WORKTREE_CONTROL_TOKEN: secret, WORKTREE_CONTROL_KNOWLEDGE_TOKEN: secret } : {});
    await repositoryReads(`cli-socket/${mode}`, cliRead, true);
    await accountsOverSocket(mode);
    await rolesOverSocket(mode);
    // D3-12: the protocol of a worker is served on the worker listener alone.
    for (const id of WORKER_PROTOCOL) assert.deepEqual(await socketOperation(id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `unix/${mode} ${id}`);
    remoteEvidence.notServed.push({ listener: "unix", mode, operations: WORKER_PROTOCOL });
    for (const closedStderr of [false, true]) await step(`session-describe-unix-${mode}-closed-stdout${closedStderr ? "-and-stderr" : ""}`,
      () => closedSessionOutput("socket", closedStderr));
    const socket = join(directoryArgs[3], "admin.sock"), hidden = socket + ".hidden";
    await rename(socket, hidden);
    try {
      const refused = await refusal(currentCli, ["session", "describe"]);
      assert.deepEqual(refused, { error: { category: "unavailable", status: 503, reason: "admin_socket_missing", retry: "none", effect: null } });
    } finally { await rename(hidden, socket); }
    await step(`coordination-unix-${mode}`, () => coordinationOverSocket(mode, secret));
    matrixCell("unix", mode, "operator", "unix", "credential_on_local_listener", `operations-unix-${mode}`);
    matrixCell("cli-socket", mode, "operator", "unix", "admin_socket_missing (CLI has no credential input)", `operations-unix-${mode}`);
  });
}
/** The operator's saved coordination session file, its exact published key order and its guard. */
const operatorSessionPath = () => join(directoryArgs[3], "operator-session.json");
const OPERATOR_SESSION_KEYS = ["format", "version", "sessionId", "secret", "installationId", "mode", "policyGeneration"];
/** Leftovers of a file mutation in the state directory: the guard directory and the private publication names. */
const operatorSessionLeftovers = async () => (await readdir(directoryArgs[3])).filter(name => name.startsWith(".operator-session"));
/** The saved file, checked private: a regular file of this user with one link and mode 0600, one canonical JSON line. */
async function savedOperatorSession(label) {
  const stat = await lstat(operatorSessionPath());
  assert(stat.isFile() && stat.nlink === 1 && stat.uid === process.getuid() && (stat.mode & 0o7777) === 0o600, `${label}: the operator session file is private`);
  const bytes = await readFile(operatorSessionPath()), text = bytes.toString("utf8");
  assert(text.endsWith("\n") && !text.slice(0, -1).includes("\n"), `${label}: the operator session file is one line`);
  const record = JSON.parse(text);
  assert.deepEqual(Object.keys(record), OPERATOR_SESSION_KEYS, `${label}: the operator session file keys`);
  assert(record.format === "worktree-control-operator-session" && record.version === 1, `${label}: the operator session file format`);
  assert.deepEqual(await operatorSessionLeftovers(), [], `${label}: no guard or publication name is left`);
  return { bytes, record };
}
/** Publishes `bytes` as the operator session file the way a private writer would: a fresh 0600 name, then one rename. */
async function replaceOperatorSession(bytes) {
  const temporary = join(directoryArgs[3], `fixture-session-${randomUUID()}.json`);
  await writeFile(temporary, bytes, { mode: 0o600, flag: "wx" }); await chmod(temporary, 0o600); await rename(temporary, operatorSessionPath());
}
/** Whether the controller lock and the database owner lock exist. */
const ownerLocks = () => [existsSync(join(directoryArgs[3], "controller.lock")), existsSync(join(directoryArgs[1], "state.sqlite3.owner.lock"))];
/**
 * D1c-2 on the installed package: the online unix operator's explicit coordination session through the real CLI, with
 * the controller of this mode running. Open saves a private file and prints the ID and the first-use deadline only; a
 * renewal before any use keeps that deadline; the first bound project read records the first use; renewal after it
 * extends only the deadline. A file naming another installation, a wrong secret, the secret on the API or MCP listener
 * and a hidden socket are refused with no row or file change. In open and token mode the controller is then stopped: the
 * three verbs refuse without the controller, take no lock and change no store file, and the lock-held offline read
 * ignores the file; after a restart under the same policy the same unix session and a real SDK MCP session resume (the
 * MCP one is then closed with terminateSession). Close removes the file; renew and close then find no session, the
 * closed secret binds nothing, and its receipt answers only a close. No secret reaches any output, store file or record.
 * better-auth skips the restart: the steps after this one keep the human's provider session of the running controller.
 */
async function coordinationOverSocket(mode, secret) {
  const outputs = [], restart = mode !== "better-auth", label = `unix/${mode} coordination`;
  const run = async args => { const result = await command(currentCli, args); outputs.push(result.stdout, result.stderr); return result; };
  const succeeded = async (verb, keys) => {
    const result = await run(["session", verb]);
    assert.equal(result.code, 0, `${label}: session ${verb} succeeds`);
    const value = JSON.parse(result.stdout); assert.deepEqual(Object.keys(value), keys, `${label}: session ${verb} prints the ID and one timestamp`);
    return value;
  };
  const refused = async args => {
    const result = await run(args);
    assert.equal(result.code, 1, `${label}: ${args.join(" ")} is refused`); assert.equal(result.stdout, "");
    return JSON.parse(result.stderr.trim().split("\n").at(-1));
  };
  const ids = observe(db => db.prepare("SELECT id FROM knowledge_projects ORDER BY id").all().map(row => row.id));
  const listed = async () => {
    const result = await run(["projects", "list", "--limit", "100"]);
    assert.equal(result.code, 0, `${label}: projects list`);
    const value = JSON.parse(result.stdout); assert.deepEqual(value.items.filter(item => item.projectId !== null).map(item => item.projectId), ids);
    return value;
  };
  const network = secret ? { Authorization: `Bearer ${secret}` } : {};
  assert(!existsSync(operatorSessionPath()), `${label}: no operator session is saved before open`);

  // Open: the file holds the secret and the controller's facts; the output only the ID and the first-use deadline.
  const opened = await succeeded("open", ["sessionId", "expiresAt"]);
  const file = await savedOperatorSession(`${label} open`);
  const id = coordinationSecret(file.record.secret, label);
  assert.equal(file.record.sessionId, id); assert.equal(opened.sessionId, id);
  assert.equal(file.record.installationId, checkpointInstallation()); assert.equal(file.record.mode, mode);
  assert(Number.isSafeInteger(file.record.policyGeneration) && file.record.policyGeneration >= 0);
  const presented = { "Coordination-Session": file.record.secret, "Coordination-Operator": `${file.record.installationId}.${mode}.${file.record.policyGeneration}` };
  let row = coordinationRow(id);
  assert.deepEqual({ ...row, created_at: 0, expires_at: 0 }, { id, generation: row.generation, installation_id: file.record.installationId, mode,
    policy_generation: file.record.policyGeneration, listener: "unix", actor_kind: "operator", account_id: null, path: "operator_unix", credential_id: null,
    created_at: 0, first_used_at: null, last_activity_at: null, expires_at: 0, closed_at: null, retain_until: null }, `${label}: the stored binding`);
  assert.equal(row.expires_at, row.created_at + COORDINATION_MS.firstUse); assert.equal(Date.parse(opened.expiresAt), row.expires_at);
  // A second open never replaces the saved session and sends nothing.
  assert.deepEqual(await refused(["session", "open"]), mutationRefusal("operator_session_exists", "conflict", 409));
  assert((await readFile(operatorSessionPath())).equals(file.bytes), `${label}: the refused open kept the file`);
  // Renewal alone is no first use: the same deadline, nothing recorded.
  assert.deepEqual(await succeeded("renew", ["sessionId", "expiresAt"]), opened, `${label}: an unused renewal keeps the first-use deadline`);
  assert.deepEqual(coordinationRow(id), row, `${label}: an unused renewal writes nothing`);
  // The first bound online read is the first use, and moves the deadline to the idle bound.
  await listed();
  const used = await quietRow(id);
  assert(used.first_used_at !== null && used.first_used_at <= used.last_activity_at && used.first_used_at >= used.created_at, `${label}: the bound read is the first use`);
  assert.equal(used.expires_at, Math.min(used.last_activity_at + COORDINATION_MS.idle, used.created_at + COORDINATION_MS.lifetime));
  assert.deepEqual({ ...used, first_used_at: null, last_activity_at: null, expires_at: row.expires_at }, row, `${label}: use changes only the use and the deadline`);
  row = used;
  const renewed = await succeeded("renew", ["sessionId", "expiresAt"]);
  let current = coordinationRow(id);
  assert.equal(renewed.sessionId, id); assert.equal(Date.parse(renewed.expiresAt), current.expires_at); assert(current.expires_at >= row.expires_at);
  assert.deepEqual({ ...current, expires_at: row.expires_at }, row, `${label}: renewal changes only the deadline and records no use`);
  row = current;

  // Refusals that change nothing: another installation's facts, a wrong secret, the secret on another listener, a hidden socket.
  const rewrite = record => replaceOperatorSession(Buffer.from(`${JSON.stringify(record)}\n`, "utf8"));
  const flip = text => `${text[0] === "0" ? "1" : "0"}${text.slice(1)}`;
  await rewrite({ ...file.record, installationId: flip(file.record.installationId) });
  assert.deepEqual(await refused(["projects", "list"]), operationRefusal("coordination_operator_mismatch"), `${label}: another installation's file`);
  assert.deepEqual(await refused(["session", "renew"]), operationRefusal("coordination_operator_mismatch"), `${label}: another installation's renewal`);
  assert(existsSync(operatorSessionPath()), `${label}: a refused renewal keeps the file`);
  await rewrite({ ...file.record, secret: `${file.record.secret.slice(0, 41)}${flip(file.record.secret.slice(41))}` });
  assert.deepEqual(await refused(["projects", "list"]), operationRefusal("invalid_coordination_session"), `${label}: a wrong secret`);
  await replaceOperatorSession(file.bytes);
  assert((await savedOperatorSession(`${label} restored`)).bytes.equals(file.bytes));
  const api = await fetch(endpoint + "/api/operations/project.list", { method: "POST", headers: { "Content-Type": "application/json", ...network,
    "Coordination-Session": file.record.secret }, body: "{}" });
  assert.equal(api.status, 401); assert.deepEqual(await api.json(), operationRefusal("invalid_coordination_session"), `${label}: the unix secret on the API listener`);
  const mcp = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...network,
    "Mcp-Session-Id": file.record.secret }, body: JSON.stringify({ jsonrpc: "2.0", id: 51, method: "tools/list" }) });
  assert.equal(mcp.status, 200);
  assert.deepEqual(await mcp.json(), { jsonrpc: "2.0", id: 51, error: { code: -32000, message: "invalid_coordination_session", data: operationRefusal("invalid_coordination_session").error } },
    `${label}: the unix secret on the MCP listener`);
  const socket = join(directoryArgs[3], "admin.sock"), hidden = socket + ".coordination-hidden";
  await rename(socket, hidden);
  try {
    const missing = mutationRefusal("admin_socket_missing", "unavailable", 503);
    assert.deepEqual(await refused(["session", "renew"]), missing); assert.deepEqual(await refused(["session", "close"]), missing);
    assert.deepEqual(await refused(["projects", "list"]), { error: { category: "unavailable", status: 503, reason: "admin_socket_missing", retry: "none", effect: null } },
      `${label}: a bound read without the socket never becomes another read`);
  } finally { await rename(hidden, socket); }
  assert((await savedOperatorSession(`${label} after refusals`)).bytes.equals(file.bytes));
  assert.deepEqual(coordinationRow(id), row, `${label}: no refusal changed the session`);
  await assertNoCoordinationLeak(`${label} before close`, outputs);

  let resumedMcp = null;
  if (restart) {
    // A real SDK session of this mode's network caller, used once, to resume after the restart.
    const { Client, StreamableHTTPClientTransport } = operationsSdk;
    const before = new Client({ name: "installed-coordination-restart", version: "1" }); clients.push(before);
    const transport = new StreamableHTTPClientTransport(new URL(mcpURL), { requestInit: { headers: network } });
    await before.connect(transport);
    const handle = transport.sessionId, mcpId = coordinationSecret(handle, `${label} mcp`);
    assert(!(await before.callTool({ name: "session_describe", arguments: {} })).isError);
    const mcpRow = await quietRow(mcpId);
    assert(mcpRow.listener === "mcp" && mcpRow.path === MCP_COORDINATION_PATH[mode] && mcpRow.first_used_at !== null && mcpRow.closed_at === null, `${label}: the MCP session is used`);
    await assertNoCoordinationLeak(`${label} before restart`, outputs);
    // The controller stops (the SDK client only disconnects, it sends no DELETE): no controller, no fallback.
    await stop();
    const files = await sourceFiles(), locks = ownerLocks();
    assert.deepEqual(locks, [false, false], `${label}: no owner lock without a controller`);
    const missing = mutationRefusal("admin_socket_missing", "unavailable", 503);
    assert.deepEqual(await refused(["session", "renew"]), missing, `${label}: renew without a controller`);
    assert.deepEqual(await refused(["session", "close"]), missing, `${label}: close without a controller`);
    assert.deepEqual(await refused(["session", "open"]), mutationRefusal("operator_session_exists", "conflict", 409), `${label}: open without a controller`);
    assert.deepEqual(await sourceFiles(), files, `${label}: the refused verbs changed no store file`);
    assert.deepEqual(ownerLocks(), locks, `${label}: the refused verbs took no lock`);
    assert((await savedOperatorSession(`${label} offline`)).bytes.equals(file.bytes));
    // The lock-held offline read ignores the file: it runs as the offline operator and leaves the session alone.
    const offline = await listed();
    for (const item of offline.items) for (const registration of item.registrations) assert.equal(registration.phase, "stopped");
    assert((await savedOperatorSession(`${label} offline read`)).bytes.equals(file.bytes));
    assert.deepEqual(coordinationRow(id), row, `${label}: the offline read did not use the session`);
    assert.deepEqual(coordinationRow(mcpId), mcpRow);
    await start();
    // The same policy: activation keeps both sessions, and the new live boundaries resume them without a new credential.
    assert.deepEqual(coordinationRow(id), row, `${label}: the restart kept the unix session`);
    assert.deepEqual(coordinationRow(mcpId), mcpRow, `${label}: the restart kept the MCP session`);
    await listed();
    current = await quietRow(id);
    assert(current.first_used_at === row.first_used_at && current.last_activity_at >= row.last_activity_at && current.closed_at === null, `${label}: the resumed read is a later use`);
    row = current;
    const after = new Client({ name: "installed-coordination-resumed", version: "1" }); clients.push(after);
    const resumed = new StreamableHTTPClientTransport(new URL(mcpURL), { sessionId: handle, requestInit: { headers: network } });
    await after.connect(resumed);
    const described = await after.callTool({ name: "session_describe", arguments: {} });
    assert(!described.isError && described.structuredContent.listener === "mcp" && described.structuredContent.mode === mode, `${label}: the resumed MCP session`);
    const kept = await quietRow(mcpId);
    assert(kept.first_used_at === mcpRow.first_used_at && kept.last_activity_at >= mcpRow.last_activity_at && kept.closed_at === null, `${label}: no new MCP session was opened`);
    await resumed.terminateSession();
    assert.equal(resumed.sessionId, undefined);
    const ended = coordinationRow(mcpId);
    assert(ended.closed_at !== null && ended.retain_until === ended.closed_at + COORDINATION_MS.receipt, `${label}: terminateSession closed the MCP session`);
    await closeClient(after);
    resumedMcp = { initializeAfterRestart: false, resumed: true, closedBy: "terminateSession" };
  }

  // Close: the file goes; the session keeps only its receipt.
  const closed = await succeeded("close", ["sessionId", "closedAt"]);
  assert.equal(closed.sessionId, id); assert(!existsSync(operatorSessionPath()), `${label}: a confirmed close removes the file`);
  assert.deepEqual(await operatorSessionLeftovers(), []);
  current = coordinationRow(id);
  assert.equal(current.closed_at, Date.parse(closed.closedAt)); assert.equal(current.retain_until, current.closed_at + COORDINATION_MS.receipt);
  assert.deepEqual({ ...current, closed_at: null, retain_until: null }, row, `${label}: close changes only the terminal fields`);
  row = current;
  const absent = mutationRefusal("operator_session_missing", "not_found", 404);
  assert.deepEqual(await refused(["session", "renew"]), absent); assert.deepEqual(await refused(["session", "close"]), absent);
  // The closed secret binds nothing; its retained receipt answers only a close, with the original result.
  const notLive = { status: 401, body: operationRefusal("coordination_session_not_live") };
  assert.deepEqual(await socketOperation("project.list", {}, presented), notLive, `${label}: the closed secret on a read`);
  assert.deepEqual(await socketOperation("coordination.renew", {}, presented), notLive, `${label}: the closed secret on a renewal`);
  assert.deepEqual(await socketOperation("coordination.close", {}, presented), { status: 200, body: closed }, `${label}: the receipt repeats the close`);
  const openKey = `installed-coordination-open-${mode}`;
  assert.deepEqual(await socketOperation("coordination.open", {}, { ...presented, "Idempotency-Key": openKey }),
    { status: 401, body: operationRefusal("invalid_coordination_presentation") }, `${label}: open refuses a presented session`);
  assert.deepEqual(idempotencyRecords(openKey), [], `${label}: the refused open retained nothing`);
  // Without the file the online read is unbound again and leaves the receipt as it was.
  await listed();
  assert.deepEqual(coordinationRow(id), row, `${label}: nothing revives the closed session`);
  await assertNoCoordinationLeak(`${label} after close`, outputs);
  coordinationEvidence.unix.push({ mode, file: "0600, one link, canonical, removed by the confirmed close", output: "sessionId and one timestamp",
    renewBeforeUse: "first-use deadline kept, no use", firstUse: "projects list", renewAfterUse: "deadline only",
    refusals: { otherInstallation: "coordination_operator_mismatch", wrongSecret: "invalid_coordination_session", api: "invalid_coordination_session",
      mcp: "invalid_coordination_session (JSON-RPC over HTTP 200)", hiddenSocket: "admin_socket_missing", reopenWhileSaved: "operator_session_exists" },
    controllerMissing: restart ? { verbs: "admin_socket_missing (open: operator_session_exists)", storeFilesUnchanged: true, locksTaken: false, offlineReadIgnoresFile: true } : "not exercised",
    restart: restart ? { samePolicy: true, unixResumed: true, mcp: resumedMcp } : "not exercised: the following steps keep the provider session of this controller",
    afterClose: { renew: "operator_session_missing", close: "operator_session_missing", closedSecret: "coordination_session_not_live", receipt: "repeats the close",
      openWithSession: "invalid_coordination_presentation", unboundRead: true } });
}
async function operationOffline(mode) {
  return step(`operations-offline-${mode}`, async () => {
    const dto = await json(currentCli, ["session", "describe"]);
    assert.equal(dto.actor.kind, "operator"); assert.equal(dto.actor.accountId, null);
    assert.equal(dto.listener, "offline"); assert.equal(dto.mode, mode);
    assert.equal(dto.freshLogin.state, "exempt");
    assert(!JSON.stringify(dto).match(/sessionId|credentialId|verifierHash/));
    // D2a offline: the same operator reads under the controller lock; no managed server runs offline.
    const projects = await json(currentCli, ["projects", "list"]);
    for (const item of projects.items) for (const registration of item.registrations) assert.equal(registration.phase, "stopped");
    assert.deepEqual(projects.items.filter(item => item.projectId !== null).map(item => item.projectId),
      observe(db => db.prepare("SELECT id FROM knowledge_projects ORDER BY id").all().map(row => row.id)).slice(0, 50));
    // D3-3c: no controller observes changes offline. The input is decided first; a valid wait is refused and leaves no lock.
    const offlineWait = (timeoutMs, projectId = firstProjectId()) => ["projects", "wait", projectId, "--cursor", WAIT_SEED, "--timeout-ms", String(timeoutMs)];
    assert.deepEqual(await refusal(currentCli, offlineWait(0)), WAIT_INVALID, `cli-offline/${mode}: the wait input is refused before any lock`);
    for (const projectId of [firstProjectId(), "missing-project"]) {
      assert.deepEqual(await refusal(currentCli, offlineWait(WAIT_SHORT_MS, projectId)), operationRefusal("controller_unavailable", "unavailable", 503, "none"),
        `cli-offline/${mode}: projects wait needs the running controller`);
    }
    assert.deepEqual(ownerLocks(), [false, false], `cli-offline/${mode}: the refused wait left no lock`);
    projectWaitEvidence.offline.push({ mode, invalidInput: "invalid_project_wait", refusal: "controller_unavailable", existingAndMissing: "alike", locksLeft: false });
    // D3-7: the running controller owns every run and the queue. The input is decided first, and no removed verb is an alias.
    const offlineTest = (operation, body) => refusal(currentCli, ["test-run", operation, "--input-stdin"], {}, body);
    assert.deepEqual(await offlineTest("test_run.read", {}), operationRefusal("invalid_test_run_input", "invalid_request", 400, "none"), `cli-offline/${mode}: the test-run input is refused before any socket`);
    for (const [operation, body] of [["test_queue.read", {}], ["test_run.read", { runId: MISSING_TOKEN }]]) {
      const refused = await offlineTest(operation, body);
      assert.deepEqual([refused.error.category, refused.error.status, refused.error.effect], ["unavailable", 503, null], `cli-offline/${mode}: ${operation} needs the running controller`);
    }
    assert.deepEqual(ownerLocks(), [false, false], `cli-offline/${mode}: the refused test-run commands left no lock`);
    testRunEvidence.offline.push({ mode, invalidInput: "invalid_test_run_input", refusal: "unavailable", locksLeft: false });
    // D3-8a: the system operations need the running controller too, and the removed commands name their replacement.
    const offlineSystem = (operation, body) => refusal(currentCli, ["system", operation, "--input-stdin"], {}, body);
    assert.deepEqual(await offlineSystem("runtime_logs.read", {}), operationRefusal("invalid_system_input", "invalid_request", 400, "none"), `cli-offline/${mode}: the system input is refused before any socket`);
    for (const operation of ["capacity.read", "diagnostics.mcp"]) {
      const refused = await offlineSystem(operation, {});
      assert.deepEqual([refused.error.category, refused.error.status, refused.error.effect], ["unavailable", 503, null], `cli-offline/${mode}: ${operation} needs the running controller`);
    }
    for (const [args, answer] of REMOVED_SYSTEM_COMMANDS) {
      const removed = await command(currentCli, args);
      assert.deepEqual([removed.code, removed.stdout, removed.stderr.trim().split("\n").at(-1)], [1, "", answer], `cli-offline/${mode}: ${args.slice(0, 2).join(" ")} is removed`);
    }
    assert.deepEqual(ownerLocks(), [false, false], `cli-offline/${mode}: the refused system commands left no lock`);
    // D3-9: the Vault has no offline access.
    const offlineVault = (operation, body) => refusal(currentCli, ["vault", operation, "--input-stdin"], {}, body);
    assert.deepEqual(await offlineVault("vault.list", {}), operationRefusal("invalid_vault_input", "invalid_request", 400, "none"), `cli-offline/${mode}: the Vault input is refused before any socket`);
    for (const [operation, body, effect] of [["vault.list", { registrationId: MISSING_TOKEN }, null], ["vault.recover_key", {}, "not_started"]]) {
      const refused = await offlineVault(operation, body);
      assert.deepEqual([refused.error.category, refused.error.status, refused.error.effect], ["unavailable", 503, effect], `cli-offline/${mode}: ${operation} needs the running controller`);
    }
    assert.deepEqual(ownerLocks(), [false, false], `cli-offline/${mode}: the refused Vault commands left no lock`);
    // D3-10: nor have the export schedules.
    const offlineUserBackup = (operation, body) => refusal(currentCli, ["user-backup", operation, "--input-stdin"], {}, body);
    assert.deepEqual(await offlineUserBackup("user_backup.artifact", {}), operationRefusal("invalid_user_backup_input", "invalid_request", 400, "none"), `cli-offline/${mode}: the export schedule input is refused before any socket`);
    for (const [operation, body, effect] of [["user_backup.overview", {}, null], ["user_export.recovery_cleanup", { executionId: MISSING_TOKEN, confirmation: "0".repeat(64) }, "not_started"]]) {
      const refused = await offlineUserBackup(operation, body);
      assert.deepEqual([refused.error.category, refused.error.status, refused.error.effect], ["unavailable", 503, effect], `cli-offline/${mode}: ${operation} needs the running controller`);
    }
    assert.deepEqual(ownerLocks(), [false, false], `cli-offline/${mode}: the refused export schedule commands left no lock`);
    // D3-11: a stopped installation makes and restores copies by path only; every read needs the running controller.
    const offlineBackup = (...args) => refusal(currentCli, ["backup", ...args]);
    assert.deepEqual(await offlineBackup("preview", "installed"), operationRefusal("invalid_backup_input", "invalid_request", 400, "none"), `cli-offline/${mode}: the backup input is refused before any socket`);
    assert.deepEqual(await offlineBackup("restore", join(root, "installed-missing-copy")), mutationRefusal("invalid_backup_input", "invalid_request", 400), `cli-offline/${mode}: a restore needs its confirmation`);
    for (const args of [["overview"], ["preview", MISSING_COPY], ["status", MISSING_TOKEN], ["remote", "status"]]) {
      const refused = await offlineBackup(...args);
      assert.deepEqual([refused.error.category, refused.error.status, refused.error.effect], ["unavailable", 503, null], `cli-offline/${mode}: backup ${args[0]} needs the running controller`);
    }
    for (const args of [["create"], ["restore", MISSING_COPY, "--confirm", "replace-entire-installation"]]) {
      // The key the command chose is its own stderr line, before the refusal.
      assert.deepEqual(await offlineBackup(...args), mutationRefusal("backup_destination_not_configured", "conflict", 409), `cli-offline/${mode}: backup ${args[0]} needs a path`);
    }
    assert.deepEqual(ownerLocks(), [false, false], `cli-offline/${mode}: the refused backup commands left no lock`);
    // D3-12: the lock of the stopped controller is enough, in every mode and without a credential.
    assert.deepEqual(await json(currentCli, ["remote-verification", "inspect"]), { attempts: [], truncated: false }, `cli-offline/${mode}: no remote attempt was recorded`);
    const offlineRecovery = (...args) => refusal(currentCli, ["remote-verification", ...args]);
    assert.deepEqual(await offlineRecovery("inspect", "--attempt-id", "missing"), operationRefusal("worker_receipt_missing", "not_found", 404, "none"), `cli-offline/${mode}: an unknown attempt`);
    assert.deepEqual(await offlineRecovery("reconcile", "--attempt-id", "missing", "--operation-id", "installed"), mutationRefusal("worker_receipt_missing", "not_found", 404), `cli-offline/${mode}: an unknown attempt is not reconciled`);
    assert.deepEqual(await offlineRecovery("reconcile", "--attempt-id", "missing"), mutationRefusal("invalid_worker_recovery_input", "invalid_request", 400), `cli-offline/${mode}: a recovery needs its operation ID`);
    assert.deepEqual(ownerLocks(), [false, false], `cli-offline/${mode}: the recovery commands left no lock`);
    workerRecoveryEvidence.offline.push({ mode, credential: "none", attempts: 0, refusal: "worker_receipt_missing", locksLeft: false });
    backupEvidence.offline.push({ mode, invalidInput: "invalid_backup_input", reads: "unavailable", withoutPath: "backup_destination_not_configured", locksLeft: false });
    userBackupEvidence.offline.push({ mode, invalidInput: "invalid_user_backup_input", refusal: "unavailable", locksLeft: false });
    vaultEvidence.offline.push({ mode, invalidInput: "invalid_vault_input", refusal: "unavailable", locksLeft: false });
    systemEvidence.offline.push({ mode, invalidInput: "invalid_system_input", refusal: "unavailable", removedCommands: REMOVED_SYSTEM_COMMANDS.map(([args]) => args.slice(0, 2).join(" ")), locksLeft: false });
    // D2b-2 offline: no retention, so an unkeyed write runs and a keyed one answers idempotency_unavailable before any effect.
    const offlineThread = ["knowledge", "threads", "create", "--project", firstProjectId(), "--title", `Installed offline ${mode} thread`, "--body", "Written offline."];
    const offlineWritten = await json(currentCli, offlineThread);
    // S2: the write under the offline controller lock is the reserved operator's, by local_lock.
    assert.equal(offlineWritten.thread.title, `Installed offline ${mode} thread`);
    assertThreadAuthor(`cli-offline/${mode}`, offlineWritten.thread, OPERATOR, "local_lock");
    // The keyed refusal: exit 1, the error alone on stderr (the complete stream is its one serialized line), nothing on stdout.
    const offlineKey = `installed-offline-${mode}`, watermark = historyWatermark();
    const offlineKeyed = await command(currentCli, [...offlineThread, "--idempotency-key", offlineKey]);
    assert.equal(offlineKeyed.code, 1); assert.equal(offlineKeyed.stdout, "");
    assert.equal(offlineKeyed.stderr, `${JSON.stringify(mutationRefusal("idempotency_unavailable", "unavailable", 503))}\n`);
    assert.equal(observe(db => db.prepare("SELECT count(*) AS n FROM knowledge_threads WHERE title=?").get(`Installed offline ${mode} thread`).n), 1);
    // No effect: the same single thread and entry, no history row or sequence step, and no idempotency record of the key.
    assertThreadAuthor(`cli-offline/${mode} after the keyed refusal`, offlineWritten.thread, OPERATOR, "local_lock");
    assert.deepEqual(historyWatermark(), watermark, "The keyed offline refusal wrote no history.");
    assert.deepEqual(idempotencyRecords(offlineKey), [], "The keyed offline refusal retained no idempotency record.");
    operatorProvenance.offlineKeyedRefusals.push({ mode, refusal: "idempotency_unavailable", threads: 1, historyUnchanged: true, records: 0 });
    // D3-2b: the generic Knowledge content command under the same lock, including the operator's local approval.
    await knowledgeChecks.offline(`cli-offline/${mode}`, mode, firstProjectId());
    await accountsOffline(mode);
    await rolesOffline(mode);
    for (const closedStderr of [false, true]) await step(`session-describe-offline-${mode}-closed-stdout${closedStderr ? "-and-stderr" : ""}`,
      () => closedSessionOutput("offline", closedStderr));
    matrixCell("cli-offline", mode, "operator", "offline", "not applicable: no credential input; mode-independent upgrade-required-offline-session-describe step covers the released-baseline refusal once", `operations-offline-${mode}`);
  });
}
async function operationWorker(mode, secret) {
  return step(`operations-worker-${mode}`, async () => {
    const call = (secret, headers = {}, operation = "session.describe", body = {}) => new Promise((accept, reject) => {
      const request = httpsRequest({ hostname: "127.0.0.1", port: workerPort, ca: workerCa, path: `/api/operations/${operation}`, method: "POST",
        headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...headers } }, response => {
        const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => { try { accept({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) }); } catch (error) { reject(error); } });
      });
      request.setTimeout(10000, () => request.destroy(new Error("Worker operations deadline"))); request.on("error", reject); request.end(JSON.stringify(body));
    });
    const reply = await call(secret); assert.equal(reply.status, 200); assert.equal(reply.body.mode, mode); assert.equal(reply.body.listener, "worker");
    assert.equal(reply.body.actor.kind, mode === "better-auth" ? "agent" : "installation");
    {
      const refused = await call(storedCredential); assert.equal(refused.status, 401);
      assert.deepEqual(refused.body, { error: { category: "unauthenticated", status: 401, reason: mode === "better-auth" ? "invalid_credential" : mode === "open" ? "credential_in_open_mode" : "credential_not_accepted_here", retry: "reauthenticate", effect: null } });
    }
    if (mode !== "open") { const missing = await call(); assert.equal(missing.status, 401); assert.deepEqual(missing.body, operationRefusal("credential_required")); }
    const cookie = await call(undefined, { Cookie: "__Secure-wtc.session_token=invalid" });
    assert.equal(cookie.status, 401); assert.deepEqual(cookie.body, operationRefusal("provider_cookie_not_supported"));
    // D3-1a: the worker listener never serves an account operation, in any mode, keyed or not, even to a caller it accepts.
    // D3-1d: nor enrollment or recovery, even with a valid password, and no refusal echoes one.
    const before = accountState(), provider = providerState();
    for (const id of ACCOUNT_OPERATIONS) {
      for (const headers of isAccountMutation(id) ? [{}, { "Idempotency-Key": `installed-worker-account-${mode}` }] : [{}]) {
        const reply = await call(secret, headers, id, accountInputs(MISSING_ACCOUNT)[id]);
        assert.deepEqual(reply, { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
      }
    }
    assert.deepEqual(accountState(), before, `worker/${mode}: no account request was served`);
    assert.deepEqual(providerState(), provider, `worker/${mode}: no enrollment or recovery was served`);
    accountEvidence.refusals.push({ surfaces: ["worker-tls"], mode, reason: "operation_not_found", written: false });
    providerEvidence.refusals.push({ surfaces: ["worker-tls"], mode, reason: "operation_not_found", written: false });
    // D3-1b: nor a role operation.
    const roles = roleState();
    for (const id of ROLE_OPERATIONS) {
      for (const headers of isRoleMutation(id) ? [{}, { "Idempotency-Key": `installed-worker-role-${mode}` }] : [{}]) {
        assert.deepEqual(await call(secret, headers, id, MISSING_ROLE_INPUTS[id]), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
      }
    }
    assert.deepEqual(roleState(), roles, `worker/${mode}: no role request was served`);
    roleEvidence.refusals.push({ surfaces: ["worker-tls"], mode, reason: "operation_not_found", written: false });
    // D3-3b: nor a project or registration mutation, keyed or not.
    const projectRows = projectMutationState();
    for (const id of PROJECT_MUTATIONS) {
      for (const headers of [{}, { "Idempotency-Key": `installed-worker-project-${mode}` }]) {
        assert.deepEqual(await call(secret, headers, id, MISSING_PROJECT_MUTATION_INPUTS[id]), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
      }
    }
    assert.deepEqual(projectMutationState(), projectRows, `worker/${mode}: no project mutation was served`);
    projectMutationEvidence.worker.push({ mode, operations: PROJECT_MUTATIONS.length, keyed: true, answer: "operation_not_found", written: false });
    // D3-7: nor a test-run or queue operation: a worker receives its work through worker.poll.
    for (const id of TEST_RUN_OPERATIONS) {
      assert.deepEqual(await call(secret, {}, id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
    }
    testRunEvidence.worker.push({ mode, operations: TEST_RUN_OPERATIONS.length, answer: "operation_not_found" });
    for (const id of SYSTEM_OPERATIONS) {
      assert.deepEqual(await call(secret, {}, id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
    }
    systemEvidence.worker.push({ mode, operations: SYSTEM_OPERATIONS.length, answer: "operation_not_found" });
    for (const id of VAULT_OPERATIONS) {
      assert.deepEqual(await call(secret, {}, id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
    }
    vaultEvidence.worker.push({ mode, operations: VAULT_OPERATIONS.length, answer: "operation_not_found" });
    for (const id of USER_BACKUP_OPERATIONS) {
      assert.deepEqual(await call(secret, {}, id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
    }
    userBackupEvidence.worker.push({ mode, operations: USER_BACKUP_OPERATIONS.length, answer: "operation_not_found" });
    for (const id of BACKUP_OPERATIONS) {
      assert.deepEqual(await call(secret, {}, id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
    }
    backupEvidence.worker.push({ mode, operations: BACKUP_OPERATIONS.length, answer: "operation_not_found" });
    for (const id of WORKER_RECOVERY_OPERATIONS) {
      assert.deepEqual(await call(secret, {}, id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
    }
    workerRecoveryEvidence.worker.push({ mode, operations: WORKER_RECOVERY_OPERATIONS.length, answer: "operation_not_found" });
    // D3-12: a worker neither submits nor registers here, and the paths of protocol 1 are gone.
    for (const id of REMOTE_OPERATIONS) {
      assert.deepEqual(await call(secret, {}, id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${id}`);
    }
    for (const path of RETIRED_WORKER_PATHS) for (const method of ["GET", "POST"]) {
      assert.deepEqual(await workerRequest(path, { method, secret }), { status: 404, body: { error: "not_found" } }, `worker/${mode} ${method} ${path}`);
    }
    remoteEvidence.notServed.push({ listener: "worker", mode, operations: REMOTE_OPERATIONS, retiredPaths: RETIRED_WORKER_PATHS });
    assert.deepEqual(await call(secret, {}, EVENTS_SUBSCRIBE, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `worker/${mode} ${EVENTS_SUBSCRIBE}`);
    eventEvidence.notServed.push({ listener: "worker", mode });
    matrixCell("worker-tls", mode, mode === "better-auth" ? "agent" : "installation", "worker", mode === "better-auth" ? "invalid_credential" : mode === "open" ? "credential_in_open_mode" : "credential_not_accepted_here", `operations-worker-${mode}`);
  });
}
async function operationMcp(mode, secret) {
  return step(`describe-rpc-${mode}`, async () => {
    const network = secret ? { Authorization: `Bearer ${secret}` } : {}, rpcHeaders = { "Content-Type": "application/json", Accept: "application/json, text/event-stream", ...network };
    const actorKind = mode === "better-auth" ? "agent" : "installation";
    /** The stored binding of an MCP session of this caller, without its times. */
    const mcpBinding = row => ({ listener: row.listener, path: row.path, actor: row.actor_kind, mode: row.mode, account: row.account_id !== null, credential: row.credential_id !== null });
    const expectedBinding = { listener: "mcp", path: MCP_COORDINATION_PATH[mode], actor: actorKind, mode, account: mode === "better-auth", credential: true };
    const deleteHandle = handle => fetch(mcpURL, { method: "DELETE", headers: { ...network, "Mcp-Session-Id": handle } });
    const notLive = id => ({ jsonrpc: "2.0", id, error: { code: -32000, message: "coordination_session_not_live", data: operationRefusal("coordination_session_not_live").error } });
    // Same stateless JSON-RPC requests as the authentication guide; also keep the real SDK client below.
    // D1c-2: the initialize opens a session and delivers its handle in `Mcp-Session-Id` alone; the following raw
    // requests present no handle and stay unbound, as before.
    let rawHandle;
    for (const message of [
      { jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "authority-example", version: "1" } } },
      { jsonrpc: "2.0", id: 2, method: "tools/list" },
      { jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "session_describe", arguments: {} } },
    ]) {
      const response = await fetch(mcpURL, { method: "POST", headers: rpcHeaders, body: JSON.stringify(message) });
      assert.equal(response.status, 200); const text = await response.text(), reply = JSON.parse(text); assert.equal(reply.id, message.id); assert.equal(reply.error, undefined);
      const handle = response.headers.get("mcp-session-id");
      if (message.method === "initialize") {
        assert.equal(reply.result.protocolVersion, "2025-03-26");
        // D3-1e: the stateless listener advertises resources, without subscriptions.
        assert.equal(typeof reply.result.capabilities.resources, "object", `mcp/${mode}: resources are advertised`);
        assert.notEqual(reply.result.capabilities.resources.subscribe, true, `mcp/${mode}: no resource subscriptions`);
        coordinationSecret(handle, `mcp/${mode} raw initialize`); rawHandle = handle;
        assert(!text.includes(handle) && !text.includes(handle.slice(-64)), `mcp/${mode}: the handle is in the header alone`);
      } else assert(handle === null, `mcp/${mode}: an unbound answer carries no handle`);
      if (message.method === "tools/list") assert.deepEqual(reply.result.tools.map(tool => tool.name), mcpToolsFor(mode), `mcp/${mode}: the tool catalogue`);
      if (message.method === "tools/call") { assert.equal(reply.result.structuredContent.listener, "mcp"); assert.equal(reply.result.structuredContent.mode, mode); assert.equal(reply.result.structuredContent.actor.kind, mode === "better-auth" ? "agent" : "installation"); }
    }
    // The raw session: issued to this caller, unused by the unbound requests; DELETE closes it with an empty 200, after
    // which it binds nothing (a JSON-RPC refusal over HTTP 200, never 404) and an initialize presenting it is invalid.
    const rawId = COORDINATION_SECRET.exec(rawHandle)[1], rawOpened = coordinationRow(rawId);
    assert.deepEqual(mcpBinding(rawOpened), expectedBinding, `mcp/${mode}: the raw initialize's binding`);
    assert(rawOpened.first_used_at === null && rawOpened.closed_at === null && rawOpened.expires_at === rawOpened.created_at + COORDINATION_MS.firstUse,
      `mcp/${mode}: the unbound requests did not use the raw session`);
    const rawDeleted = await deleteHandle(rawHandle);
    assert.equal(rawDeleted.status, 200); assert.equal(await rawDeleted.text(), ""); assert(rawDeleted.headers.get("mcp-session-id") === null);
    const rawClosed = coordinationRow(rawId);
    assert.deepEqual({ ...rawClosed, closed_at: null, retain_until: null }, rawOpened, `mcp/${mode}: DELETE changes only the terminal fields`);
    assert.equal(rawClosed.retain_until, rawClosed.closed_at + COORDINATION_MS.receipt);
    const staleList = await fetch(mcpURL, { method: "POST", headers: { ...rpcHeaders, "Mcp-Session-Id": rawHandle }, body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }) });
    assert.equal(staleList.status, 200); assert.deepEqual(await staleList.json(), notLive(4), `mcp/${mode}: the closed handle binds nothing`);
    const reinitialized = await fetch(mcpURL, { method: "POST", headers: { ...rpcHeaders, "Mcp-Session-Id": rawHandle },
      body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "resumed-initialize", version: "1" } } }) });
    assert.equal(reinitialized.status, 401); assert(reinitialized.headers.get("mcp-session-id") === null);
    assert.deepEqual(await reinitialized.json(), operationRefusal("invalid_coordination_presentation"), `mcp/${mode}: an initialize presenting a handle`);
    assert.deepEqual(coordinationRow(rawId), rawClosed, `mcp/${mode}: the refusals changed nothing`);
    const { Client, StreamableHTTPClientTransport, McpError } = operationsSdk;
    const client = new Client({ name: "installed-operations", version: "1" }); clients.push(client);
    const transport = new StreamableHTTPClientTransport(new URL(mcpURL), { requestInit: { headers: network } });
    try {
      await client.connect(transport);
      // D1c-2: the SDK keeps its initialize's fresh handle and presents it on every later request; discovery is no use.
      const sdkId = coordinationSecret(transport.sessionId, `mcp/${mode} SDK`);
      assert(sdkId !== rawId, `mcp/${mode}: the SDK's initialize opened its own session`);
      assert.deepEqual((await client.listTools()).tools.map(tool => tool.name), mcpToolsFor(mode), `mcp/${mode}: the SDK client's tool catalogue`);
      const discovered = coordinationRow(sdkId);
      assert.deepEqual(mcpBinding(discovered), expectedBinding, `mcp/${mode}: the SDK session's binding`);
      assert(discovered.first_used_at === null && discovered.closed_at === null, `mcp/${mode}: initialize, initialized and listing are no use`);
      accountEvidence.catalogues[mode] = { caller: mode === "better-auth" ? "agent" : "installation", tools: mcpToolsFor(mode).length, accountTools: mode !== "better-auth" };
      const result = await client.callTool({ name: "session_describe", arguments: {} });
      const denied = await client.callTool({ name: "session_describe", arguments: { actor: "operator" } });
      assert.equal(denied.isError, true); assert.deepEqual(denied.structuredContent, operationRefusal("unexpected_input", "invalid_request", 400, "none"));
      assert(!result.isError); const dto = result.structuredContent;
      assert.equal(dto.mode, mode); assert.equal(dto.listener, "mcp"); assert.equal(dto.actor.kind, mode === "better-auth" ? "agent" : "installation");
      // The bound tool calls are the session's first use; the structured answer never carries the handle.
      const firstUse = await quietRow(sdkId);
      assert(firstUse.first_used_at !== null && firstUse.first_used_at <= firstUse.last_activity_at && firstUse.closed_at === null, `mcp/${mode}: a bound tool call is the first use`);
      assert(![...coordinationNeedles].some(needle => JSON.stringify([result, denied]).includes(needle)), `mcp/${mode}: no answer carries a handle`);
      // D2a: the agent of the installed fixture holds no role after the authority reset; installation authority lists every project.
      const listed = await client.callTool({ name: "project_list", arguments: {} });
      assert(!listed.isError); assert.deepEqual(listed.structuredContent, await projectReadsExpected(mode, secret));
      const hidden = await client.callTool({ name: "project_status", arguments: { projectId: firstProjectId() } });
      if (mode === "better-auth") { assert.equal(hidden.isError, true); assert.deepEqual(hidden.structuredContent, operationRefusal("resource_not_found", "not_found", 404, "none")); }
      else { assert(!hidden.isError); assert.equal(hidden.structuredContent.projectId, firstProjectId()); }
      const worktrees = await client.callTool({ name: "project_worktrees", arguments: { projectId: "missing-project" } });
      assert.equal(worktrees.isError, true); assert.deepEqual(worktrees.structuredContent, operationRefusal("resource_not_found", "not_found", 404, "none"));
      // D3-3c: project_wait on the SDK client's session, its cursor reused in that session; a refusal is a JSON-RPC error.
      await projectWaits(`mcp/${mode}`, toolWait(client), firstProjectId(), { visible: mode !== "better-auth" });
      await repositoryReads(`mcp/${mode}`, toolRead(client), mode !== "better-auth");
      // D3-1e: the same reads as resource views on the same SDK client, then the catalogue, exact text and hidden IDs.
      await repositoryReads(`mcp-resource/${mode}`, resourceRead(client), mode !== "better-auth");
      await projectResources(`mcp/${mode}`, client);
      // D1c-2: a close by another holder of the handle ends it for this client too. Its next call is a JSON-RPC refusal
      // over HTTP 200: the SDK keeps the handle and neither reinitializes nor resends. terminateSession then repeats the
      // close against the retained receipt, writes nothing and forgets the handle.
      const used = await quietRow(sdkId), handle = transport.sessionId;
      const deleted = await deleteHandle(handle);
      assert.equal(deleted.status, 200); assert.equal(await deleted.text(), "");
      const closed = coordinationRow(sdkId);
      assert.deepEqual({ ...closed, closed_at: null, retain_until: null }, used, `mcp/${mode}: the SDK session closes once`);
      assert.equal(closed.retain_until, closed.closed_at + COORDINATION_MS.receipt);
      await assert.rejects(client.callTool({ name: "session_describe", arguments: {} }),
        error => error instanceof McpError && error.code === -32000 && isDeepStrictEqual(error.data, operationRefusal("coordination_session_not_live").error),
        `mcp/${mode}: the SDK client's closed session`);
      assert(transport.sessionId === handle, `mcp/${mode}: the refused client did not reinitialize`);
      await transport.terminateSession();
      assert.equal(transport.sessionId, undefined);
      assert.deepEqual(coordinationRow(sdkId), closed, `mcp/${mode}: the repeated close wrote nothing`);
      coordinationEvidence.mcp.push({ mode, actor: actorKind, path: MCP_COORDINATION_PATH[mode],
        raw: { handle: "Mcp-Session-Id of the initialize alone", unboundUse: false, deleted: "200, empty", stale: "coordination_session_not_live (JSON-RPC, HTTP 200)",
          initializeWithHandle: "invalid_coordination_presentation (HTTP 401)" },
        sdk: { presented: true, discoveryUse: false, firstUse: "tool call", closedElsewhere: "McpError -32000 coordination_session_not_live, no reinitialize",
          terminateSession: "200 against the retained receipt, nothing written" } });
    } finally { await client.close(); }
    // The wire form of a refused resource read: HTTP 200, JSON-RPC -32000 with the request ID, the reason as message and
    // the public error as data, and no contents.
    const rawRead = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 22, method: "resources/read", params: { uri: resourceUri("missing-project", "status") } }) });
    assert.equal(rawRead.status, 200);
    assert.deepEqual(await rawRead.json(), { jsonrpc: "2.0", id: 22, error: { code: -32000, message: "resource_not_found", data: MISSING_RESOURCE.error } }, `mcp/${mode}: the raw resource refusal`);
    // D3-3c: the wire form of a refused project_wait, the same JSON-RPC error; the zero-role agent's visible project too.
    const rawWaitInput = projectId => ({ projectId, cursor: WAIT_SEED, timeoutMs: WAIT_SHORT_MS });
    assert.deepEqual(await rawProjectWait(secret, rawWaitInput("missing-project"), 23), rawWaitRefusal(23, WAIT_MISSING), `mcp/${mode}: the raw project_wait refusal`);
    if (mode === "better-auth") {
      assert.deepEqual(await rawProjectWait(secret, rawWaitInput(firstProjectId()), 24), rawWaitRefusal(24, WAIT_MISSING), `mcp/${mode}: the zero-role agent's raw project_wait`);
    }
    const threadCall = { jsonrpc: "2.0", id: 21, method: "tools/call", params: { name: "knowledge_create_thread",
      arguments: { projectId: firstProjectId(), title: `Installed MCP ${mode} thread`, body: "Written over MCP.", idempotencyKey: `installed-mcp-${mode}` } } };
    const callThread = async () => (await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(threadCall) })).json();
    const mcpThread = await callThread();
    if (mode === "better-auth") {
      assert.deepEqual(mcpThread, { jsonrpc: "2.0", id: 21, error: { code: -32000, message: "resource_not_found", data: mutationRefusal("resource_not_found", "not_found", 404).error } });
      assertNoThread(`mcp/${mode} zero-role agent`, threadCall.params.arguments.title);
    } else {
      // S2: a network installation write stays the installation's, by installation_token or none, never the operator's.
      assert.equal(mcpThread.result.structuredContent.thread.createdBy, "installation");
      assertThreadAuthor(`mcp/${mode}`, mcpThread.result.structuredContent.thread, "installation", installationMethod(mode));
      assert.deepEqual(await callThread(), mcpThread);
      assertThreadAuthor(`mcp/${mode} replayed`, mcpThread.result.structuredContent.thread, "installation", installationMethod(mode));
    }
    await accountsOverMcp(mode, secret);
    for (const name of ["X-Worktree-Control-Token", "X-Worktree-Switcher-Token"]) {
      const refused = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", [name]: secret ?? storedCredential },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }) });
      assert.equal(refused.status, 401); assert.equal((await refused.json()).error.reason, "legacy_credential");
    }
    if (mode !== "open") {
      const missing = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
      assert.equal(missing.status, 401); assert.deepEqual(await missing.json(), operationRefusal("credential_required"));
    }
    const refused = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${storedCredential}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "refusal", version: "1" } } }) });
    assert.equal(refused.status, 401);
    assert.deepEqual(await refused.json(), { error: { category: "unauthenticated", status: 401, reason: mode === "better-auth" ? "invalid_credential" : mode === "open" ? "credential_in_open_mode" : "credential_not_accepted_here", retry: "reauthenticate", effect: null } });
    matrixCell("mcp", mode, mode === "better-auth" ? "agent" : "installation", "mcp", mode === "better-auth" ? "invalid_credential" : mode === "open" ? "credential_in_open_mode" : "credential_not_accepted_here", `describe-rpc-${mode}`);
  });
}
/**
 * D3-1a over MCP. The installation (open and token mode) calls each account tool, keyed or not, and gets
 * accounts_not_enabled after the input refusal. A better-auth agent, whose catalogue lists no account tool, gets for
 * every direct call (valid, keyed or malformed arguments) exactly the answer of an unknown tool. Nothing is written.
 */
async function accountsOverMcp(mode, secret) {
  const rpc = async (name, args) => {
    const response = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 31, method: "tools/call", params: { name, arguments: args } }) });
    return { status: response.status, body: await response.json() };
  };
  const unknown = await rpc("no_such_tool", {});
  assert.equal(unknown.status, 200); assert.deepEqual(mcpError(unknown.body), operationRefusal("operation_not_found", "not_found", 404, "none"));
  for (const id of FORCE_OPERATIONS) {
    const input = { registrationId: MISSING_TOKEN, ...(id === "claim.force_release" ? { claimId: MISSING_TOKEN } : {}) };
    assert.deepEqual(await rpc(MCP_TOOL(id), input), unknown, `mcp/${mode}: ${id} is unknown even on a direct call`);
  }
  assert.deepEqual(await rpc(MCP_TOOL(EVENTS_SUBSCRIBE), {}), unknown, `mcp/${mode}: the event stream is unknown even on a direct call`);
  eventEvidence.notServed.push({ listener: "mcp", mode });
  const hiddenWorkerTools = [...WORKER_PROTOCOL.map(MCP_TOOL), ...(mode === "better-auth" ? [WORKER_REGISTER_TOOL] : [])];
  for (const name of hiddenWorkerTools) assert.deepEqual(await rpc(name, {}), unknown, `mcp/${mode}: ${name} is unknown even on a direct call`);
  remoteEvidence.notServed.push({ listener: "mcp", mode, tools: hiddenWorkerTools });
  const before = accountState(), provider = providerState();
  if (mode !== "better-auth") {
    for (const id of ACCOUNT_OPERATIONS) {
      const input = accountInputs(MISSING_ACCOUNT)[id];
      const reply = await rpc(MCP_TOOL(id), input);
      assert.equal(reply.status, 200); assert.deepEqual(mcpError(reply.body), accountsNotEnabled(id), `mcp/${mode} ${id}`);
      if (isAccountMutation(id)) assert.deepEqual(mcpError((await rpc(MCP_TOOL(id), { ...input, idempotencyKey: `installed-mcp-account-${mode}` })).body), accountsNotEnabled(id), `mcp/${mode} keyed ${id}`);
    }
    assert.deepEqual(mcpError((await rpc("account_create", { kind: "robot" })).body), invalidAccountKind, `mcp/${mode}: the input refusal precedes the mode gate`);
    // D3-1d: the password check of enrollment and recovery precedes the mode gate too.
    assert.deepEqual(mcpError((await rpc("account_enroll", { ...accountInputs(MISSING_ACCOUNT)["account.enroll"], password: SHORT_PASSWORD })).body), invalidPassword, `mcp/${mode}: enroll input first`);
    assert.deepEqual(mcpError((await rpc("account_recover", { accountId: MISSING_ACCOUNT, newPassword: SHORT_PASSWORD })).body), invalidPassword, `mcp/${mode}: recover input first`);
    assert.deepEqual(accountState(), before, `mcp/${mode}: the refused account calls wrote nothing`);
    assert.deepEqual(providerState(), provider, `mcp/${mode}: the refused enrollment and recovery calls wrote nothing`);
    accountEvidence.refusals.push({ surfaces: ["mcp"], mode, actor: "installation", reason: "accounts_not_enabled", keyed: "accounts_not_enabled", inputFirst: "invalid_account_kind", written: false });
    providerEvidence.refusals.push({ surfaces: ["mcp"], mode, actor: "installation", reason: "accounts_not_enabled", keyed: "accounts_not_enabled", inputFirst: "invalid_password", written: false });
    // D3-1b: the five role tools answer the same, after the input refusal.
    const roles = roleState();
    for (const id of ROLE_OPERATIONS) {
      const input = MISSING_ROLE_INPUTS[id], reply = await rpc(MCP_TOOL(id), input);
      assert.equal(reply.status, 200); assert.deepEqual(mcpError(reply.body), rolesNotEnabled(id), `mcp/${mode} ${id}`);
      if (isRoleMutation(id)) assert.deepEqual(mcpError((await rpc(MCP_TOOL(id), { ...input, idempotencyKey: `installed-mcp-role-${mode}` })).body), rolesNotEnabled(id), `mcp/${mode} keyed ${id}`);
    }
    const notProjectRole = mcpError((await rpc("role_grant", { ...MISSING_ROLE_INPUTS["role.grant"], role: "admin" })).body);
    assert.deepEqual([notProjectRole.error.category, notProjectRole.error.status, notProjectRole.error.effect], ["invalid_request", 400, "not_started"], `mcp/${mode}: the role input refusal precedes the mode gate`);
    assert.deepEqual(roleState(), roles, `mcp/${mode}: the refused role calls wrote nothing`);
    roleEvidence.refusals.push({ surfaces: ["mcp"], mode, actor: "installation", reason: "accounts_not_enabled", keyed: "accounts_not_enabled", inputFirst: "invalid_request", written: false });
    return;
  }
  const roles = roleState();
  for (const [id, input] of [...ACCOUNT_OPERATIONS.map(id => [id, accountInputs(MISSING_ACCOUNT)[id]]), ...ROLE_OPERATIONS.map(id => [id, MISSING_ROLE_INPUTS[id]])]) {
    for (const args of [input, { ...input, idempotencyKey: "installed-mcp-account-agent" }, { invalid: true }]) {
      assert.deepEqual(await rpc(MCP_TOOL(id), args), unknown, `mcp/better-auth: a direct agent call of ${MCP_TOOL(id)} is answered like an unknown tool`);
    }
  }
  assert.deepEqual(accountState(), before, "mcp/better-auth: the hidden account and role tools wrote nothing");
  assert.deepEqual(providerState(), provider, "mcp/better-auth: the hidden enrollment and recovery tools wrote nothing");
  assert.deepEqual(roleState(), roles, "mcp/better-auth: the hidden role tools wrote nothing");
  accountEvidence.agent.push({ surface: "mcp", catalogue: OPERATION_TOOLS.length, hiddenCalls: (ACCOUNT_OPERATIONS.length + ROLE_OPERATIONS.length) * 3, answer: "operation_not_found (identical to an unknown tool)", written: false });
  providerEvidence.refusals.push({ surfaces: ["mcp"], mode, actor: "agent", hiddenTools: ["account_enroll", "account_recover"], answer: "operation_not_found (identical to an unknown tool)", written: false });
  roleEvidence.refusals.push({ surfaces: ["mcp"], mode, actor: "agent", hiddenTools: ROLE_TOOLS, answer: "operation_not_found (identical to an unknown tool)", written: false });
}
async function operationApi(mode, secret) {
  await operationWorker(mode, secret);
  await operationMcp(mode, secret);
  await operationProjectReads(mode, secret);
  await step(`operations-api-${mode}`, async () => {
    const denied = await fetch(endpoint + "/api/operations/session.describe", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${storedCredential}` }, body: "{}" });
    assert.equal(denied.status, 401); const reason = mode === "better-auth" ? "invalid_credential" : mode === "open" ? "credential_in_open_mode" : "credential_not_accepted_here";
    assert.deepEqual(await denied.json(), operationRefusal(reason));
    if (mode !== "open") {
      const missing = await fetch(endpoint + "/api/operations/session.describe", { method: "POST", headers: { "Content-Type": "application/json" }, body: "{}" });
      assert.equal(missing.status, 401); assert.deepEqual(await missing.json(), operationRefusal("credential_required"));
    }
    const reply = await fetch(endpoint + "/api/operations/session.describe", { method: "POST", headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: "{}" });
    assert.equal(reply.status, 200); const body = await reply.json(); assert.equal(body.mode, mode); assert.equal(body.listener, "api"); assert.equal(body.actor.kind, mode === "better-auth" ? "agent" : "installation");
    // D3-1a over the API bearer: the installation gets accounts_not_enabled outside better-auth mode (the input refusal
    // first); a better-auth agent is human_only on every account operation, keyed or not. Nothing is written.
    const account = async (id, input, key) => {
      const response = await fetch(endpoint + `/api/operations/${id}`, { method: "POST", headers: { "Content-Type": "application/json",
        ...(key ? { "Idempotency-Key": key } : {}), ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(input) });
      return { status: response.status, body: await response.json() };
    };
    const before = accountState(), provider = providerState();
    for (const id of ACCOUNT_OPERATIONS) {
      const expected = mode === "better-auth" ? { status: 403, body: accountRefusal(id, "human_only", "forbidden", 403) } : { status: 503, body: accountsNotEnabled(id) };
      const input = accountInputs(MISSING_ACCOUNT)[id];
      assert.deepEqual(await account(id, input), expected, `api-bearer/${mode} ${id}`);
      if (isAccountMutation(id)) assert.deepEqual(await account(id, input, `installed-api-account-${mode}`), expected, `api-bearer/${mode} keyed ${id}`);
    }
    if (mode !== "better-auth") {
      assert.deepEqual(await account("account.create", { kind: "robot" }), { status: 400, body: invalidAccountKind });
      // D3-1d: the password check of enrollment and recovery precedes the mode gate too.
      assert.deepEqual(await account("account.enroll", { ...accountInputs(MISSING_ACCOUNT)["account.enroll"], password: SHORT_PASSWORD }), { status: 400, body: invalidPassword });
      assert.deepEqual(await account("account.recover", { accountId: MISSING_ACCOUNT, newPassword: SHORT_PASSWORD }), { status: 400, body: invalidPassword });
    }
    assert.deepEqual(accountState(), before, `api-bearer/${mode}: the refused account requests wrote nothing`);
    assert.deepEqual(providerState(), provider, `api-bearer/${mode}: the refused enrollment and recovery requests wrote nothing`);
    providerEvidence.refusals.push({ surfaces: ["api-bearer"], mode, actor: mode === "better-auth" ? "agent" : "installation",
      reason: mode === "better-auth" ? "human_only" : "accounts_not_enabled", inputFirst: mode === "better-auth" ? null : "invalid_password", written: false });
    // D3-1b over the API bearer: the installation gets accounts_not_enabled outside better-auth mode (the input refusal
    // first); a zero-role better-auth agent is human_only on the installation role and cannot find a project to manage.
    const roles = roleState();
    for (const id of ROLE_OPERATIONS) {
      const expected = mode !== "better-auth" ? { status: 503, body: rolesNotEnabled(id) }
        : id.startsWith("admin_role.") ? { status: 403, body: roleRefusal(id, "human_only", "forbidden", 403) } : { status: 404, body: roleRefusal(id, "resource_not_found", "not_found", 404) };
      assert.deepEqual(await account(id, MISSING_ROLE_INPUTS[id]), expected, `api-bearer/${mode} ${id}`);
      if (isRoleMutation(id)) assert.deepEqual(await account(id, MISSING_ROLE_INPUTS[id], `installed-api-role-${mode}`), expected, `api-bearer/${mode} keyed ${id}`);
    }
    if (mode !== "better-auth") assert.deepEqual(await account("role.grant", { ...MISSING_ROLE_INPUTS["role.grant"], role: "admin" }), { status: 400, body: invalidRole });
    assert.deepEqual(roleState(), roles, `api-bearer/${mode}: the refused role requests wrote nothing`);
    roleEvidence.refusals.push({ surfaces: ["api-bearer"], mode, actor: mode === "better-auth" ? "agent" : "installation",
      reason: mode === "better-auth" ? "human_only (admin_role.*), resource_not_found (role.*)" : "accounts_not_enabled", written: false });
    accountEvidence.refusals.push({ surfaces: ["api-bearer"], mode, actor: mode === "better-auth" ? "agent" : "installation",
      reason: mode === "better-auth" ? "human_only" : "accounts_not_enabled", written: false });
    // D3-12: the protocol of a worker is served on the worker listener alone, whoever asks.
    for (const id of WORKER_PROTOCOL) assert.deepEqual(await account(id, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `api-bearer/${mode} ${id}`);
    remoteEvidence.notServed.push({ listener: "api", mode, operations: WORKER_PROTOCOL });
    // D3-1e (#28): the removed client routes, with this mode's accepted bearer (none in open mode) and with no credential.
    await retiredClientRoutes(`api-bearer/${mode}`, mode, mode === "better-auth" ? "agent_token" : mode === "open" ? "none" : "installation_token", plainRouteCall(secret));
    if (secret) await retiredClientRoutes(`api-no-credential/${mode}`, mode, "none", plainRouteCall(undefined));
    matrixCell("api-bearer", mode, mode === "better-auth" ? "agent" : "installation", "api", reason, `operations-api-${mode}`);
  });
}
/** The first stored Knowledge project, read from the installed database. */
const firstProjectId = () => observe(db => db.prepare("SELECT id FROM knowledge_projects ORDER BY id LIMIT 1").get().id);
/** What project.list releases on this fixture: nothing to a zero-role agent, every project (sorted) to installation authority. */
async function projectReadsExpected(mode, secret) {
  if (mode === "better-auth") return { items: [], nextCursor: null };
  const ids = observe(db => db.prepare("SELECT id FROM knowledge_projects ORDER BY id").all().map(row => row.id));
  const reply = await fetch(endpoint + "/api/operations/project.list", { method: "POST", headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: "{}" });
  const body = await reply.json(); assert.deepEqual(body.items.filter(item => item.projectId !== null).map(item => item.projectId), ids);
  return body;
}
async function operationProjectReads(mode, secret) {
  return step(`project-reads-${mode}`, async () => {
    const call = async (id, body, base = endpoint, extra = {}) => {
      const reply = await fetch(base + `/api/operations/${id}`, { method: "POST", headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(body), ...extra });
      return { status: reply.status, body: await reply.json() };
    };
    const projectId = firstProjectId();
    const listed = await call("project.list", {});
    assert.equal(listed.status, 200); assert.deepEqual(listed.body, await projectReadsExpected(mode, secret));
    const status = await call("project.status", { projectId }), worktrees = await call("project.worktrees", { projectId });
    const missingStatus = await call("project.status", { projectId: "missing-project" }), missingWorktrees = await call("project.worktrees", { projectId: "missing-project" });
    for (const missing of [missingStatus, missingWorktrees]) { assert.equal(missing.status, 404); assert.deepEqual(missing.body, operationRefusal("resource_not_found", "not_found", 404, "none")); }
    if (mode === "better-auth") {
      // A zero-role agent cannot tell an existing project from a missing one.
      assert.deepEqual(status, missingStatus); assert.deepEqual(worktrees, missingWorktrees);
    } else {
      assert.equal(status.status, 200); assert.equal(status.body.projectId, projectId); assert.equal(typeof status.body.revision, "number");
      assert.equal(worktrees.status, 200); assert.deepEqual(Object.keys(worktrees.body).sort(), ["projectId", "registrations", "registrationsTruncated"]);
    }
    // D3-3c: project.wait for this mode's network caller. The installation waits on its visible project; the zero-role
    // agent's wait on it is refused exactly like a missing project's.
    await projectWaits(`api-bearer/${mode}`, call, projectId, { visible: mode !== "better-auth", invalid: true });
    const invalid = await call("project.list", { limit: 0 });
    assert.equal(invalid.status, 400); assert.deepEqual(invalid.body, operationRefusal("invalid_limit", "invalid_request", 400, "none"));
    // Project reads are not served on the worker listener in any mode.
    const worker = await new Promise((accept, reject) => {
      const request = httpsRequest({ hostname: "127.0.0.1", port: workerPort, ca: workerCa, path: "/api/operations/project.list", method: "POST",
        headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) } }, response => {
        const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
        response.on("end", () => { try { accept({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) }); } catch (error) { reject(error); } });
      });
      request.setTimeout(10000, () => request.destroy(new Error("Worker operations deadline"))); request.on("error", reject); request.end("{}");
    });
    assert.equal(worker.status, 404); assert.deepEqual(worker.body, operationRefusal("operation_not_found", "not_found", 404, "none"));
    // D2b-2: the thread write with the Idempotency-Key header, then its replay.
    const apiThread = async () => {
      const reply = await fetch(endpoint + "/api/operations/knowledge.create_thread", { method: "POST", headers: { "Content-Type": "application/json", "Idempotency-Key": `installed-api-${mode}`,
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify({ projectId, title: `Installed API ${mode} thread`, body: "Written over the API." }) });
      return { status: reply.status, body: await reply.json() };
    };
    const apiWritten = await apiThread();
    if (mode === "better-auth") {
      assert.deepEqual(apiWritten, { status: 404, body: mutationRefusal("resource_not_found", "not_found", 404) });
      assertNoThread(`api-bearer/${mode} zero-role agent`, `Installed API ${mode} thread`);
    } else {
      assert.equal(apiWritten.status, 200); assert.equal(apiWritten.body.thread.createdBy, "installation");
      assertThreadAuthor(`api-bearer/${mode}`, apiWritten.body.thread, "installation", installationMethod(mode));
      assert.deepEqual(await apiThread(), apiWritten);
      assert.equal(observe(db => db.prepare("SELECT count(*) AS n FROM knowledge_threads WHERE title=?").get(`Installed API ${mode} thread`).n), 1);
      assertThreadAuthor(`api-bearer/${mode} replayed`, apiWritten.body.thread, "installation", installationMethod(mode));
    }
    // D3-2b: the Knowledge content operations on the API and /mcp/operations for this mode's network caller.
    await knowledgeChecks.network(`api-bearer/${mode}`, mode, secret, projectId);
    await repositoryReads(`api-bearer/${mode}`, bearerRead(secret), mode !== "better-auth");
  });
}
/**
 * D2a with a provider cookie: the human's project reads follow their stored roles. After an upgrade the converted former
 * owner holds the installation `admin` role and reads every project; the zero-role agent of the same request matrix sees
 * none of them. D2b-2 with the same cookie: the admin writes a thread through the cookie POST with a key and replays it,
 * attributed to its human account; without a role (the fresh lane's operator-created human) the write is not found.
 * An authorized agent write on API or MCP is not demonstrated here: no supported fixture or release command grants an
 * agent a project role yet (D3-1b), so the installed better-auth agent stays the zero-role agent, refused on both.
 */
async function projectReadsAsHuman(browser, accountId, agentToken) {
  const ids = observe(db => db.prepare("SELECT id FROM knowledge_projects ORDER BY id").all().map(row => row.id));
  const admin = observe(db => db.prepare("SELECT count(*) n FROM account_grants WHERE account_id=? AND role='admin' AND scope_kind='installation'").get(accountId).n) === 1;
  const projectId = ids[0];
  const listed = await browser.call("/api/operations/project.list", {});
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.items.filter(item => item.projectId !== null).map(item => item.projectId), admin ? ids : []);
  for (const id of ["project.status", "project.worktrees"]) {
    const reply = await browser.call(`/api/operations/${id}`, { projectId }), missing = await browser.call(`/api/operations/${id}`, { projectId: "missing-project" });
    assert.equal(missing.status, 404); assert.deepEqual(missing.body, operationRefusal("resource_not_found", "not_found", 404, "none"));
    if (!admin) { assert.deepEqual(reply, missing); continue; }
    assert.equal(reply.status, 200, `${id} as the installation admin`); assert.equal(reply.body.projectId, projectId);
    if (id === "project.status") { assert.equal(typeof reply.body.revision, "number"); assert.equal(typeof reply.body.writable, "boolean"); }
    else for (const entry of reply.body.registrations) assert(["complete", "partial", "unavailable"].includes(entry.discovery));
  }
  const viaAgent = await fetch(endpoint + "/api/operations/project.status", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentToken}` }, body: JSON.stringify({ projectId }) });
  assert.equal(viaAgent.status, 404, "The zero-role agent cannot see the project the admin reads.");
  // The admin cookie reads the real repositories; without a role (the fresh lane's owner) the same cookie reads nothing.
  await repositoryReads(admin ? "api-cookie/better-auth/admin" : "api-cookie/better-auth/no-role", (operation, input) => browser.call(`/api/operations/${operation}`, input), admin);
  const writable = observe(db => db.prepare("SELECT id FROM knowledge_projects WHERE status='active' ORDER BY id LIMIT 1").get())?.id;
  assert(writable, "An active project for the cookie thread write.");
  const title = `Installed cookie thread ${admin ? "admin" : "no-role"}`;
  const writeThread = () => browser.call("/api/operations/knowledge.create_thread", { projectId: writable, title, body: "Written with a provider session." },
    { "Idempotency-Key": `installed-cookie-${admin ? "admin" : "no-role"}` });
  const written = await writeThread();
  const stored = () => observe(db => db.prepare("SELECT t.created_by, h.principal_id, h.authentication_method FROM knowledge_threads t JOIN knowledge_history h ON h.record_kind='thread' AND h.record_id=t.id WHERE t.title=?").all(title));
  if (admin) {
    assert.equal(written.status, 200, "The installation admin writes a thread with its cookie.");
    assert.equal(written.body.thread.createdBy, accountId); assert.equal(written.body.thread.projectId, writable); assert.equal(written.body.thread.title, title);
    assert.deepEqual(await writeThread(), written, "The keyed cookie write replays the same answer.");
    assert.deepEqual(stored(), [{ created_by: accountId, principal_id: accountId, authentication_method: "provider_session" }]);
    // S2: the human's write keeps its account and provider session, distinct from the operator and the installation.
    assertThreadAuthor("api-cookie/better-auth human", written.body.thread, accountId, "provider_session");
  } else {
    assert.deepEqual(written, { status: 404, body: mutationRefusal("resource_not_found", "not_found", 404) });
    assert.deepEqual(stored(), []);
  }
}
/**
 * D3-1a with a provider cookie. The converted human admin (upgraded lane) lists and reads accounts, creates an agent
 * with a key (replayed; another payload conflicts) and disables it with a key (replayed), and cannot disable itself as
 * the last active admin; each change is audited as its own by provider_session and retained under its account. A human
 * without a role (the fresh lane: no implicit admin) is permission_denied on every account operation. No positive
 * project grant is made through the new operations: project grants come with D3-1b.
 */
async function accountsAsHuman(browser, accountId) {
  const admin = accountGrantRows(accountId).some(grant => grant.role === "admin" && grant.scope_kind === "installation" && grant.project_id === null);
  const call = (id, input, key) => browser.call(`/api/operations/${id}`, input, key ? { "Idempotency-Key": key } : {});
  const before = accountState();
  if (!admin) {
    // D3-1d: also enrollment and its own recovery, with a fresh login: the role is missing, not the freshness.
    const provider = providerState();
    for (const id of ACCOUNT_OPERATIONS) {
      const input = accountInputs(accountId)[id], expected = { status: 403, body: accountRefusal(id, "permission_denied", "forbidden", 403) };
      assert.deepEqual(await call(id, input), expected, `api-cookie/better-auth no-role ${id}`);
      if (isAccountMutation(id)) assert.deepEqual(await call(id, input, `installed-cookie-account-no-role-${id}`), expected, `api-cookie/better-auth no-role keyed ${id}`);
    }
    assert.deepEqual(accountState(), before, "The no-role human's account requests wrote nothing.");
    assert.deepEqual(providerState(), provider, "The no-role human's enrollment and recovery requests wrote nothing.");
    assert.equal((await browser.call("/api/operations/session.describe", {})).status, 200, "The refused recovery of its own account did not end the session.");
    accountEvidence.human.push({ role: "none", lane: "fresh", reason: "permission_denied", operations: ACCOUNT_OPERATIONS.length, written: false });
    providerEvidence.refusals.push({ surfaces: ["api-cookie"], mode: "better-auth", actor: "human without a role", reason: "permission_denied", sessionKept: true, written: false });
    return;
  }
  const listed = await call("account.list", {});
  assert.equal(listed.status, 200); assertAccountList("api-cookie/better-auth admin", listed.body);
  assert.deepEqual(await socketOperation("account.list", {}), listed, "The admin and the operator list the same accounts.");
  const self = await call("account.get", { accountId });
  assert.equal(self.status, 200);
  // D3-1b: the revision of the converted human's admin set; the conversion's grant gave it its first revision.
  assert.match(self.body.account.adminRevision, REVISION_HEX, "A held admin role has a 32-hex revision.");
  assert.deepEqual({ ...self.body.account, tokens: undefined }, { accountId, kind: "human", status: "active", enrollment: "active", tokens: undefined, tokensTruncated: false,
    roles: { installation: ["admin"], projects: [] }, adminRevision: self.body.account.adminRevision }, "The converted human is an enrolled installation admin.");
  assert.deepEqual(await call("account.get", { accountId: MISSING_ACCOUNT }), { status: 404, body: operationRefusal("account_not_found", "not_found", 404, "none") });
  const key = "installed-cookie-account-create", created = await call("account.create", { kind: "agent" }, key);
  assert.equal(created.status, 200); const agentId = created.body.account.accountId;
  assert.deepEqual(created.body, { account: newAccount(agentId, "agent") });
  assert.deepEqual(await call("account.create", { kind: "agent" }, key), created, "The keyed cookie create replays.");
  assert.deepEqual(await call("account.create", { kind: "human" }, key), { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) });
  assert.deepEqual(await call("account.get", { accountId: agentId }), { status: 200, body: { account: accountDetail(agentId, "agent") } });
  const disableKey = "installed-cookie-account-disable", disabled = await call("account.disable", { accountId: agentId }, disableKey);
  assert.deepEqual(disabled, { status: 200, body: disabledResult(agentId, "agent") });
  assert.deepEqual(await call("account.disable", { accountId: agentId }, disableKey), disabled, "The keyed cookie disable replays.");
  const unchanged = accountState();
  assert.deepEqual(await call("account.disable", { accountId }), { status: 409, body: mutationRefusal("last_admin", "conflict", 409) }, "The last active admin cannot disable itself.");
  assert.deepEqual(accountState(), unchanged, "The last-admin refusal wrote nothing.");
  const cookie = { actor: accountId, method: "provider_session" };
  assert.deepEqual(accountAudit(agentId), createdThenDisabled("agent", cookie, cookie), "Each change is audited as the human's own.");
  assert.deepEqual(accountAudit(accountId).filter(row => row.event === "account.disabled"), [], "The refused self-disable is not audited.");
  assert.deepEqual(accountRecords().filter(record => [key, disableKey].includes(record.key)),
    [{ key, principal: `account:${accountId}`, state: "completed" }, { key: disableKey, principal: `account:${accountId}`, state: "completed" }]);
  assert.equal(observe(db => db.prepare("SELECT count(*) n FROM account_grants WHERE scope_kind<>'installation'").get().n), 0, "No project grant is made (D3-1b).");
  accountEvidence.human.push({ role: "admin", lane: "upgraded", via: "converted owner enrolled with the real provider", list: true, get: true, create: "agent", replayed: true,
    conflict: "idempotency_conflict", disabled: true, lastAdmin: "last_admin", audit: "account/provider_session", records: 2 });
}
/**
 * Two registrations of real Git repositories, made with the seeding version's own interfaces only: the linked registration
 * (its repository on `main` and one linked worktree on `feature`, whose tracked file is modified) and its neighbour.
 */
async function gitRepositories() {
  const gitEnv = { ...env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@invalid.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@invalid.test" };
  const git = (args, cwd) => bounded("git", args, { cwd, env: gitEnv });
  const make = async name => {
    const directory = join(root, name); await mkdir(directory);
    // A dev script: the seeding version resolves a Node.js launch command when the repository is registered.
    await writeFile(join(directory, "package.json"), JSON.stringify({ scripts: { dev: "node server.mjs", test: "node -e 0" } }));
    await writeFile(join(directory, "tracked.txt"), "one\n");
    for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "real repository fixture"]]) await git(args, directory);
    return realpath(directory);
  };
  const main = await make("linked-repo"), neighbour = await make("neighbour-repo");
  await git(["worktree", "add", "-q", "-b", "feature", join(root, "linked-feature")], main);
  const feature = await realpath(join(root, "linked-feature"));
  await writeFile(join(feature, "tracked.txt"), "changed\n");
  const head = (await git(["rev-parse", "HEAD"], main)).stdout.trim(), neighbourHead = (await git(["rev-parse", "HEAD"], neighbour)).stdout.trim();
  return { main, feature, neighbour, head, neighbourHead, linked: null, neighbourRegistration: null, projectId: null, neighbourProjectId: null, upgradeLinks: false };
}
/** The operator's accepted link decisions of every upgrade inspect in the released-baseline lane. */
const linkDecisions = () => [{ registrationId: repositories.linked, projectId: repositories.projectId }, { registrationId: repositories.neighbourRegistration, projectId: repositories.neighbourProjectId }];
async function decisionsArgs() {
  if (!repositories.upgradeLinks) return [];
  const file = join(root, "mapping-decisions.json");
  await writeFile(file, JSON.stringify({ links: linkDecisions() }), { mode: 0o600 });
  return ["--decisions", file];
}
/** The review accepts both links into the existing projects; the stored parents after apply are checked by {@link assertLinkedParents}. */
function assertLinkedReview(inspection) {
  for (const { registrationId, projectId } of linkDecisions()) {
    const row = inspection.review.mapping.registrations.find(entry => entry.id === registrationId);
    assert(row, `The mapping review lists registration ${registrationId}.`);
    assert.deepEqual(row.outcome, { projectId, basis: "accepted_link", created: false, existing: true });
    assert.equal(row.link.projectId, projectId); assert.equal(row.link.accepted, true);
  }
  assert.deepEqual(inspection.decisions.mapping.links, [...linkDecisions()].sort((a, b) => a.registrationId < b.registrationId ? -1 : 1));
}
function assertLinkedParents() {
  for (const { registrationId, projectId } of linkDecisions()) {
    assert.equal(observe(db => db.prepare("SELECT parent_project_id p FROM projects WHERE id=?").get(registrationId).p), projectId, "The accepted link is the registration's parent.");
  }
}
const fixturePaths = () => [repositories.main, repositories.feature, repositories.neighbour];
/** No fixture path, nor the repository directory names, appears anywhere in a denied or foreign answer. */
function assertWithoutPaths(value, paths, what) {
  const text = JSON.stringify(value);
  for (const path of paths) assert(!text.includes(path), `${what} must not contain ${path}`);
}
const tree = (path, branch, head, dirty) => ({ path, branch, head, shortHead: head.slice(0, 8), detached: false, locked: false, prunable: false, dirty });
/**
 * Project reads of one caller over the fixture's real repositories. `read(operation, input)` answers `{ status, body }`.
 * Permitted (installation authority, the local operator, the installation admin): the linked project releases exactly its
 * registration's two worktrees with path, branch, head and dirty state, and nothing of the neighbour; the neighbouring
 * project releases only its own. Its status and listing item name the registration with one positive mapping version,
 * the same on both, and the registration ID is never the project's. Denied (a caller without a project role): both
 * existing projects answer exactly like a missing one, and no answer contains a fixture path. Both lanes hold parented
 * registrations: the fresh lane's from projects attach (D3-3b), the upgraded lane's from the accepted upgrade links.
 */
async function repositoryReads(label, read, permitted) {
  repositoryEvidence.push({ label, permitted, lane: repositories.upgradeLinks ? "linked by accepted upgrade links" : "attached by projects attach" });
  const listed = await read("project.list", { limit: 50 });
  assert.equal(listed.status, 200, `${label}: project.list`);
  if (!permitted) { assert.deepEqual(listed.body, { items: [], nextCursor: null }); assertWithoutPaths(listed.body, fixturePaths(), `${label} listing`); }
  const missing = { worktrees: await read("project.worktrees", { projectId: "missing-project" }), status: await read("project.status", { projectId: "missing-project" }) };
  for (const value of Object.values(missing)) { assert.equal(value.status, 404); assert.deepEqual(value.body, operationRefusal("resource_not_found", "not_found", 404, "none")); }
  const projects = [
    { projectId: repositories.projectId, registrationId: repositories.linked, own: [repositories.main, repositories.feature], foreign: [repositories.neighbour],
      worktrees: [tree(repositories.main, "main", repositories.head, false), tree(repositories.feature, "feature", repositories.head, true)] },
    { projectId: repositories.neighbourProjectId, registrationId: repositories.neighbourRegistration, own: [repositories.neighbour], foreign: [repositories.main, repositories.feature],
      worktrees: [tree(repositories.neighbour, "main", repositories.neighbourHead, false)] },
  ];
  for (const project of projects) {
    assert.notEqual(project.registrationId, project.projectId, `${label}: the registration ID is distinct from its project's`);
    const worktrees = await read("project.worktrees", { projectId: project.projectId }), status = await read("project.status", { projectId: project.projectId });
    if (!permitted) {
      assert.deepEqual(worktrees, missing.worktrees, `${label}: an existing project's worktrees are refused like a missing project`);
      assert.deepEqual(status, missing.status, `${label}: an existing project's status is refused like a missing project`);
      assertWithoutPaths([worktrees, status], fixturePaths(), `${label} refusal`);
      // A registration ID is never a project ID: the caller learns nothing from it either.
      assert.deepEqual(await read("project.status", { projectId: project.registrationId }), missing.status, `${label}: a registration ID answers like a missing project`);
      continue;
    }
    assert.equal(worktrees.status, 200, `${label}: project.worktrees`);
    assert.deepEqual(worktrees.body, { projectId: project.projectId, registrationsTruncated: false,
      registrations: [{ registrationId: project.registrationId, discovery: "complete", worktreesTruncated: false, worktrees: project.worktrees }] });
    assert.equal(status.status, 200, `${label}: project.status`);
    assert.deepEqual(status.body.registrations.map(entry => [entry.registrationId, entry.selectedWorktreePath ?? entry.worktreePath]), [[project.registrationId, project.own[0]]]);
    const item = listed.body.items.find(entry => entry.projectId === project.projectId);
    assert(item, `${label}: the project is listed`);
    assert.deepEqual(item.registrations.map(entry => [entry.registrationId, entry.worktreePath]), [[project.registrationId, project.own[0]]]);
    // D3-3b: the mapping version a move or detach must name, stamped and the same on the status and the listing.
    const version = status.body.registrations[0].mappingVersion;
    assert(Number.isSafeInteger(version) && version > 0, `${label}: the registration carries a stamped mapping version`);
    assert.equal(item.registrations[0].mappingVersion, version, `${label}: project.list and project.status name the same mapping version`);
    assert.equal(version, observe(db => db.prepare("SELECT mapping_version v FROM projects WHERE id=?").get(project.registrationId).v), `${label}: the stored mapping version`);
    assert.equal(listed.body.items.some(entry => entry.projectId === project.registrationId), false, `${label}: no listed project has the registration's ID`);
    assert.deepEqual(await read("project.status", { projectId: project.registrationId }), missing.status, `${label}: a registration ID is not a project`);
    assertWithoutPaths([worktrees.body, status.body, item], project.foreign, `${label} ${project.projectId}`);
  }
}
/** HTTP project reads with a bearer credential (or none, in open mode). */
const bearerRead = secret => async (operation, input) => {
  const reply = await fetch(endpoint + `/api/operations/${operation}`, { method: "POST", headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(input) });
  return { status: reply.status, body: await reply.json() };
};
/** MCP project reads through the installed SDK client: a tool error carries the same refusal body as HTTP. */
const toolRead = client => async (operation, input) => {
  const result = await client.callTool({ name: operation.replace(".", "_"), arguments: input });
  return result.isError ? { status: result.structuredContent.error.status, body: result.structuredContent } : { status: 200, body: result.structuredContent };
};
/** Project reads of the local operator through the installed CLI and the private socket. */
const cliRead = async (operation, input) => {
  const verb = operation.split(".")[1];
  const result = await command(currentCli, verb === "list" ? ["projects", "list", "--limit", String(input.limit)] : ["projects", verb, input.projectId]);
  if (result.code === 0) return { status: 200, body: JSON.parse(result.stdout) };
  const body = JSON.parse(result.stderr.trim().split("\n").at(-1)); return { status: body.error.status, body };
};
/**
 * D3-3c, project.wait on the installed package. A cursor is opaque and bound to its caller, so an issued one never
 * enters an assertion message, a step or the report: each is kept in `waitCursorNeedles` and checked absent at the end.
 */
const projectWaitEvidence = { probes: [], recheck: [], offline: [] };
const waitCursorNeedles = new Set();
/** Each visible probe's issued cursor by its label: kept here only, for the distinctness checks at the end. */
const waitIssued = new Map();
/**
 * The visible probes, in the order they run: per installed mode (token, then open) `mcp/` (the SDK client's
 * coordination session), `api-bearer/` (the installation) and `cli-socket/` (the operator, which open and token
 * mode record as the installation); in better-auth the operator on the socket, then the reader agent on the API (its
 * account) and on MCP (its SDK session), both on the reader's one project.
 */
const WAIT_VISIBLE_PROBES = Object.freeze(["mcp/token", "api-bearer/token", "cli-socket/token", "mcp/open", "api-bearer/open", "cli-socket/open",
  "cli-socket/better-auth", "api-bearer/better-auth reader", "mcp/better-auth reader"]);
/**
 * The only probes that may be issued one cursor: in open and token mode the API caller and the socket operator are
 * one durable principal (decide.ts `durablePrincipal`), so the same project, epoch and view issue them the same
 * digest. Every other pair differs in its binding (session, account, operator or installation) or its controller run.
 */
const WAIT_SHARED_PRINCIPAL = Object.freeze([["api-bearer/token", "cli-socket/token"], ["api-bearer/open", "cli-socket/open"]]);
/** A cursor the controller never issued: it differs from every issued one, so it answers at once as a change. */
const WAIT_SEED = "unobserved";
/** The short authorized timeout of the unchanged answer, and the 10 s default that the seed must not wait for. */
const WAIT_SHORT_MS = 150, WAIT_DEFAULT_MS = 10_000, WAIT_MAX_MS = 20_000;
/** An issued cursor is an unpadded base64url SHA-256 digest; the epoch is the controller run's random UUID. */
const WAIT_CURSOR = /^[A-Za-z0-9_-]{43}$/;
const WAIT_EPOCH = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const WAIT_KEYS = ["changed", "cursor", "epoch", "projectId", "retryAfterMs"];
const WAIT_MISSING = operationRefusal("resource_not_found", "not_found", 404, "none");
const WAIT_INVALID = operationRefusal("invalid_project_wait", "invalid_request", 400, "none");
/**
 * project_wait through the installed SDK client, other reads through `toolRead`. A wait answers a plain result; its
 * refusal is a JSON-RPC -32000 error whose data is the public error, never an isError tool result.
 */
const toolWait = client => async (operation, input) => {
  if (operation !== "project.wait") return toolRead(client)(operation, input);
  const outcome = await client.callTool({ name: PROJECT_WAIT_TOOL, arguments: input }).then(result => ({ result }), error => ({ error }));
  if (outcome.result) {
    assert.notEqual(outcome.result.isError, true, "project_wait never answers an isError tool result.");
    return { status: 200, body: outcome.result.structuredContent };
  }
  assert(outcome.error instanceof operationsSdk.McpError && outcome.error.code === -32000, "A refused project_wait is a JSON-RPC -32000 error.");
  const data = outcome.error.data;
  assert(typeof data === "object" && data !== null && typeof data.status === "number", "The refusal's data is the public error.");
  return { status: data.status, body: { error: data } };
};
/** One raw unbound project_wait request on /mcp/operations: HTTP 200 and the JSON-RPC envelope as sent on the wire. */
async function rawProjectWait(secret, input, id) {
  const reply = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: PROJECT_WAIT_TOOL, arguments: input } }) });
  assert.equal(reply.status, 200, "A refused raw project_wait is answered over HTTP 200.");
  return reply.json();
}
/** The wire form of a refused project_wait: the request's ID, code -32000, the reason as message, the public error as data. */
const rawWaitRefusal = (id, refused) => ({ jsonrpc: "2.0", id, error: { code: -32000, message: refused.error.reason, data: refused.error } });
/** `projects wait` and `projects status --compact` through the installed CLI, as `{ status, body }`. */
const cliWait = async (operation, input) => {
  const args = operation === "project.status" ? ["projects", "status", input.projectId, "--compact"]
    : ["projects", "wait", input.projectId, "--cursor", input.cursor, ...(input.timeoutMs === undefined ? [] : ["--timeout-ms", String(input.timeoutMs)])];
  const result = await command(currentCli, args);
  if (result.code === 0) return { status: 200, body: JSON.parse(result.stdout) };
  const body = JSON.parse(result.stderr.trim().split("\n").at(-1)); return { status: body.error.status, body };
};
/**
 * One caller's project.wait through `call(operation, input)` (API, MCP tool or CLI), which also reads the compact
 * project.status page on the same surface. A missing project and each `hidden` one are refused alike, without a cursor
 * or status. When `visible`: the never-issued seed, on the 10 s default, answers at once as a change with a fresh cursor
 * and exactly the first compact project.status page; that cursor, on a short authorized timeout, answers unchanged
 * after the timeout with the same cursor, retry advice and no status key. Otherwise the project itself answers like a
 * missing one. `invalid` adds the input refusal of a zero timeout and one above the maximum. Returns the issued cursor
 * (null when refused) for a later recheck.
 */
async function projectWaits(label, call, projectId, { visible, hidden = [], invalid = false }) {
  const wait = input => call("project.wait", input);
  const missing = await wait({ projectId: "missing-project", cursor: WAIT_SEED, timeoutMs: WAIT_SHORT_MS });
  assert.deepEqual(missing, { status: 404, body: WAIT_MISSING }, `${label}: project.wait on a missing project`);
  for (const id of hidden) assert.deepEqual(await wait({ projectId: id, cursor: WAIT_SEED, timeoutMs: WAIT_SHORT_MS }), missing, `${label}: a foreign project waits like a missing one`);
  if (invalid) for (const timeoutMs of [0, WAIT_MAX_MS + 1]) {
    assert.deepEqual(await wait({ projectId, cursor: WAIT_SEED, timeoutMs }), { status: 400, body: WAIT_INVALID }, `${label}: a timeout outside 1..${WAIT_MAX_MS} ms`);
  }
  const seededAt = Date.now(), seeded = await wait({ projectId, cursor: WAIT_SEED }), seedMs = Date.now() - seededAt;
  const evidence = { label, visible, foreign: hidden.length, missing: "resource_not_found", invalidInput: invalid ? "invalid_project_wait" : "not probed here" };
  if (!visible) {
    assert.deepEqual(seeded, missing, `${label}: the project waits like a missing one, with no cursor or status`);
    projectWaitEvidence.probes.push({ ...evidence, seed: "resource_not_found", timeout: "not reached" });
    return null;
  }
  assert.equal(seeded.status, 200, `${label}: the seed answers`);
  const { cursor, epoch } = seeded.body;
  assert(typeof cursor === "string" && WAIT_CURSOR.test(cursor) && cursor !== WAIT_SEED, `${label}: the seed issues a cursor`);
  waitCursorNeedles.add(cursor);
  assert(!waitIssued.has(label), `${label}: one visible probe per label`); waitIssued.set(label, cursor);
  assert(typeof epoch === "string" && WAIT_EPOCH.test(epoch), `${label}: the seed names the controller epoch`);
  assert.deepEqual(Object.keys(seeded.body).sort(), [...WAIT_KEYS, "status"], `${label}: the seed's keys`);
  assert(seeded.body.projectId === projectId && seeded.body.changed === true && seeded.body.retryAfterMs === 1_000, `${label}: the seed is a change of this project`);
  assert(seedMs < WAIT_DEFAULT_MS - 1_000, `${label}: the seed answers at once, not after the default wait`);
  const page = await call("project.status", { projectId, compact: true });
  assert.equal(page.status, 200, `${label}: the compact project.status`);
  assert.deepEqual(seeded.body.status, page.body, `${label}: the change carries exactly the first compact project.status page`);
  const waitedAt = Date.now(), unchanged = await wait({ projectId, cursor, timeoutMs: WAIT_SHORT_MS }), waitedMs = Date.now() - waitedAt;
  assert.equal(unchanged.status, 200, `${label}: the authorized timeout answers`);
  assert.deepEqual(Object.keys(unchanged.body).sort(), WAIT_KEYS, `${label}: a timeout carries no status key`);
  assert(unchanged.body.projectId === projectId && unchanged.body.changed === false && unchanged.body.cursor === cursor && unchanged.body.epoch === epoch
    && unchanged.body.retryAfterMs === 2_000, `${label}: a timeout carries the same cursor and the retry advice`);
  assert(waitedMs >= WAIT_SHORT_MS - 10 && waitedMs < WAIT_DEFAULT_MS - 1_000, `${label}: the unchanged answer came after the short timeout`);
  projectWaitEvidence.probes.push({ ...evidence, seed: "changed, fresh cursor, first compact project.status page", timeout: `unchanged after ${WAIT_SHORT_MS} ms, same cursor, no status`,
    writable: page.body.writable });
  return cursor;
}
/**
 * D3-1e (row 1.R). The three project resources live on /mcp/operations as views of project.list, project.status and
 * project.worktrees; a refusal is JSON-RPC -32000 whose message is the reason and whose data is the public error. Every
 * URI outside the exact grammar is answered like a missing project: no normalization, no query alias. D3-7 adds the
 * test queue, a view of test_queue.read, and D3-8a the server limit, a view of capacity.read.
 */
const RESOURCE_ROOT = "worktree-switcher://projects", QUEUE_RESOURCE = "worktree-switcher://tests/queue", CAPACITY_RESOURCE = "worktree-switcher://capacity";
const resourceUri = (projectId, kind) => `${RESOURCE_ROOT}/${projectId}/${kind}`;
const RESOURCE_TEMPLATES = [`${RESOURCE_ROOT}/{projectId}/status`, `${RESOURCE_ROOT}/{projectId}/worktrees`];
const MISSING_RESOURCE = operationRefusal("resource_not_found", "not_found", 404, "none");
const nonCanonicalUris = projectId => [`${RESOURCE_ROOT}?limit=1`, `${RESOURCE_ROOT}/`, `${RESOURCE_ROOT}/${projectId}`, `${RESOURCE_ROOT}/${projectId}/status/`,
  `${RESOURCE_ROOT}/${projectId}/status?compact=true`, `${RESOURCE_ROOT}/${projectId}/worktrees#top`, `${RESOURCE_ROOT}/${projectId}/storage`,
  `WORKTREE-SWITCHER://projects/${projectId}/status`, `${CAPACITY_RESOURCE}/`, `${QUEUE_RESOURCE}/`];
/** One resource read: `{ status, body, text }` from its one JSON text item, or `{ status, body }` from its -32000 refusal. */
async function resourceOutcome(client, uri) {
  const outcome = await client.readResource({ uri }).then(value => ({ value }), error => ({ error }));
  if ("value" in outcome) {
    const { contents } = outcome.value;
    assert.equal(contents.length, 1, `${uri}: exactly one content item`);
    assert.deepEqual([contents[0].uri, contents[0].mimeType, typeof contents[0].text, contents[0].blob], [uri, "application/json", "string", undefined],
      `${uri}: one application/json text item carrying the request URI`);
    return { status: 200, body: JSON.parse(contents[0].text), text: contents[0].text };
  }
  const { error } = outcome;
  assert(error instanceof operationsSdk.McpError, `${uri}: a refused read rejects with an MCP error`);
  assert.equal(error.code, -32000, `${uri}: a refused read is JSON-RPC -32000`);
  assert.deepEqual(Object.keys(error.data ?? {}).sort(), ["category", "effect", "reason", "retry", "status"], `${uri}: the data is the public error`);
  assert.equal(error.message, `MCP error -32000: ${error.data.reason}`, `${uri}: the message is the reason`);
  return { status: error.data.status, body: { error: error.data } };
}
/** Project reads as resource views on one SDK client, in the shape {@link repositoryReads} takes; the root is the default first page. */
const resourceRead = client => async (operation, input) => {
  if (operation === "project.list") assert.deepEqual(input, { limit: 50 }, "The root resource is the default page of 50.");
  const { status, body } = await resourceOutcome(client, operation === "project.list" ? RESOURCE_ROOT : resourceUri(input.projectId, operation.split(".")[1]));
  return { status, body };
};
/**
 * The resource catalogue of one caller against its own tools: resources/list is the root, the test queue, the server limit and, per visible non-null
 * projectId of the first project.list page, its status and worktrees URIs; the two static templates name no project;
 * every read returns exactly the text of the matching tool. Every project the caller cannot see, every registration ID
 * (never a project ID), and every non-canonical URI answers exactly like a missing project, so nothing enumerates a
 * hidden ID. Parentless (projectId null) items appear only for full authority and contribute no URI.
 */
async function projectResources(label, client) {
  const fullAuthority = (await client.callTool({ name: "session_describe", arguments: {} })).structuredContent.fullAuthority === true;
  const page = await client.callTool({ name: "project_list", arguments: {} });
  assert.notEqual(page.isError, true, `${label}: project_list`);
  const { items, nextCursor } = page.structuredContent, visible = items.filter(item => item.projectId !== null).map(item => item.projectId);
  const all = observe(db => db.prepare("SELECT id, status FROM knowledge_projects ORDER BY id").all());
  const registrations = observe(db => db.prepare("SELECT id, parent_project_id AS parent FROM projects ORDER BY id").all());
  assert(all.length + registrations.length < 50, `${label}: the fixture fits one page`); assert.equal(nextCursor, null);
  const parentless = items.filter(item => item.projectId === null).length;
  if (fullAuthority) {
    assert.deepEqual(visible, all.map(row => row.id), `${label}: full authority sees every project, archived included`);
    assert.equal(parentless, registrations.filter(row => row.parent === null).length, `${label}: full authority sees every parentless registration as its own item`);
  } else assert.equal(parentless, 0, `${label}: only full authority sees a parentless registration`);
  const listed = await client.listResources();
  assert.deepEqual(listed.resources.map(resource => resource.uri), [RESOURCE_ROOT, QUEUE_RESOURCE, CAPACITY_RESOURCE, ...visible.flatMap(id => [resourceUri(id, "status"), resourceUri(id, "worktrees")])],
    `${label}: resources/list is the root, the queue, the server limit and two URIs per visible project`);
  assert.equal(listed.nextCursor, undefined, `${label}: the last page carries no cursor`);
  const templates = (await client.listResourceTemplates()).resourceTemplates;
  assert.deepEqual(templates.map(template => template.uriTemplate).sort(), RESOURCE_TEMPLATES, `${label}: the two static templates`);
  const templateText = JSON.stringify(templates);
  for (const id of [...all.map(row => row.id), ...registrations.map(row => row.id)]) assert(!templateText.includes(id), `${label}: the templates name no project or registration`);
  const root = await resourceOutcome(client, RESOURCE_ROOT);
  assert.equal(root.text, page.content[0].text, `${label}: the root is the exact text of the default project_list page`);
  // D3-7 and D3-8a: the queue and the server limit need project:read on any project, so a caller without a visible project is refused.
  const installation = {};
  for (const [name, uri, tool] of [["queue", QUEUE_RESOURCE, "test_queue_read"], ["capacity", CAPACITY_RESOURCE, "capacity_read"]]) {
    const read = await resourceOutcome(client, uri), called = await client.callTool({ name: tool, arguments: {} });
    if (fullAuthority || visible.length) {
      assert.notEqual(called.isError, true, `${label}: ${tool}`);
      assert.equal(read.text, called.content[0].text, `${label}: the ${name} resource is the exact text of ${tool}`);
    } else {
      assert.deepEqual(read, { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") }, `${label}: a caller without a project reads no ${name}`);
      assert.deepEqual([called.isError, called.structuredContent], [true, read.body], `${label}: ${tool} is refused alike`);
    }
    installation[name] = read.status;
  }
  for (const id of visible) for (const [kind, tool] of [["status", "project_status"], ["worktrees", "project_worktrees"]]) {
    const read = await resourceOutcome(client, resourceUri(id, kind)), called = await client.callTool({ name: tool, arguments: { projectId: id } });
    assert.notEqual(called.isError, true, `${label}: ${tool} ${id}`);
    assert.equal(read.text, called.content[0].text, `${label}: the ${kind} resource of ${id} is the exact text of ${tool}`);
  }
  const missing = await resourceOutcome(client, resourceUri("missing-project", "status"));
  assert.deepEqual(missing, { status: 404, body: MISSING_RESOURCE }, `${label}: a missing project`);
  assert.deepEqual(await resourceOutcome(client, resourceUri("missing-project", "worktrees")), missing, `${label}: a missing project's worktrees`);
  const hidden = all.map(row => row.id).filter(id => !visible.includes(id)), probes = [...hidden, ...registrations.map(row => row.id).filter(id => !all.some(row => row.id === id))];
  for (const id of probes) for (const kind of ["status", "worktrees"]) {
    assert.deepEqual(await resourceOutcome(client, resourceUri(id, kind)), missing, `${label}: ${kind} of a hidden project or a registration ID answers like a missing project`);
  }
  for (const uri of nonCanonicalUris(visible[0] ?? all[0]?.id ?? "missing-project")) assert.deepEqual(await resourceOutcome(client, uri), missing, `${label}: ${uri} is not a resource`);
  resourceEvidence.push({ label, fullAuthority, visible: visible.length, archivedVisible: all.filter(row => row.status === "archived" && visible.includes(row.id)).length,
    parentlessItems: parentless, uris: listed.resources.length, templates: templates.length, ...installation, exactText: 1 + visible.length * 2,
    hiddenProbed: hidden.length, registrationIdsProbed: probes.length - hidden.length, nonCanonical: nonCanonicalUris("x").length, answer: "resource_not_found" });
  return { visible, uris: listed.resources.map(resource => resource.uri) };
}
/**
 * The MCP tools of the released versions whose names left with the address /mcp. The catalogue of /mcp/operations keeps
 * no alias of them: each is an unknown tool there.
 */
const REMOVED_LEGACY_TOOLS = ["get_identity", "list_projects", "get_project_status", "get_project_status_compact", "list_worktrees",
  "claim_project", "renew_project_claim", "release_project_claim", "start_project", "restart_project", "stop_project",
  "claim_force_release", "runtime_force_stop", "list_test_presets",
  "run_test", "get_test_run", "get_test_run_status", "get_test_run_summary", "get_test_run_logs", "cancel_test_run", "list_test_runs", "get_test_metrics",
  "compare_test_runs", "get_test_queue", "wait_for_status_change",
  "get_runtime_logs", "get_project_storage", "get_server_capacity", "configure_godot_web", "get_web_export_status", "rebuild_web_export", "dev_vault",
  "submit_remote_verification", "get_remote_verification", "get_remote_verification_logs", "cancel_remote_verification"];
/** One unbound JSON-RPC request on /mcp/operations with `secret` as bearer (none in open mode). */
const operationsRpc = async (secret, method, params) => {
  const response = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
    ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify({ jsonrpc: "2.0", id: 71, method, params }) });
  return { status: response.status, body: await response.json() };
};
/**
 * The removed address for one caller of `mode`. No credential, the caller's own, a wrong one and `others` all get the one
 * 410 with GET, POST and DELETE; none opens a coordination session or records a credential use, and neither the former
 * tools nor the former resources are reachable by naming them there. Then /mcp/operations decides the same credentials:
 * the caller's own answers as `actor`, the wrong one and a missing one are refused with their exact reason, and every
 * former tool name is an unknown tool.
 */
async function mcpAddressRemoved(label, mode, secret, actor, others = []) {
  const sessionIds = () => observe(db => db.prepare("SELECT id FROM coordination_sessions").all().map(row => row.id));
  const usage = () => observe(db => db.prepare("SELECT id, last_used_at FROM principal_credentials ORDER BY id").all());
  const wrong = mode === "better-auth" ? `wts_${randomUUID()}_${"0".repeat(64)}` : `wsi_${randomUUID()}_${"0".repeat(64)}`;
  const registrationId = observe(db => db.prepare("SELECT id FROM projects ORDER BY id LIMIT 1").get())?.id ?? MISSING_TOKEN;
  const sessionsBefore = new Set(sessionIds()), usageBefore = usage();
  let requests = await proveRemovedMcpAddress(mcpListener(), [null, ...(secret ? [secret] : []), wrong, ...others]);
  for (const [method, params] of [["tools/list", {}], ["tools/call", { name: "claim_project", arguments: { projectId: registrationId } }], ["resources/list", {}], ["resources/templates/list", {}],
    ...[RESOURCE_ROOT, QUEUE_RESOURCE, CAPACITY_RESOURCE, resourceUri(registrationId, "status"), resourceUri(registrationId, "worktrees")].map(uri => ["resources/read", { uri }])]) {
    await removedMcpRequest(mcpListener(), { credential: secret, message: { jsonrpc: "2.0", id: 72, method, params } }); requests += 1;
  }
  assert(sessionIds().every(id => sessionsBefore.has(id)), `${label}: the removed address opened no session`);
  assert.deepEqual(usage(), usageBefore, `${label}: the removed address recorded no credential use`);
  const described = await operationsRpc(secret, "tools/call", { name: "session_describe", arguments: {} });
  assert.equal(described.status, 200, `${label}: the caller's credential works on /mcp/operations`);
  assert.deepEqual([described.body.result?.structuredContent?.actor.kind, described.body.result?.structuredContent?.mode, described.body.result?.structuredContent?.listener], [actor, mode, "mcp"], `${label}: the caller on /mcp/operations`);
  const reason = mode === "open" ? "credential_in_open_mode" : "invalid_credential";
  assert.deepEqual(await operationsRpc(wrong, "tools/list"), { status: 401, body: operationRefusal(reason) }, `${label}: a wrong credential on /mcp/operations`);
  if (mode !== "open") assert.deepEqual(await operationsRpc(null, "tools/list"), { status: 401, body: operationRefusal("credential_required") }, `${label}: no credential on /mcp/operations`);
  for (const name of REMOVED_LEGACY_TOOLS) {
    const reply = await operationsRpc(secret, "tools/call", { name, arguments: name === "get_identity" || name === "list_projects" ? {} : { projectId: registrationId } });
    assert.equal(reply.status, 200); assert.deepEqual(mcpError(reply.body), operationRefusal("operation_not_found", "not_found", 404, "none"), `${label}: ${name} is an unknown tool`);
  }
  removedAddressEvidence.push({ label, mode, actor, requests, answer: "410 naming /mcp/operations", formerTools: "operation_not_found on /mcp/operations", wrongCredential: reason });
}
const cookieJar = () => {
  const cookies = new Map();
  return { cookies, async call(path, body, headers = {}, method = body === undefined ? "GET" : "POST") {
    // Node's HTTP client sends the canonical Host used by the real TLS proxy.
    // fetch may discard a caller-supplied Host and is unsuitable for this fixture.
    const response = await new Promise((accept, reject) => {
      const request = httpRequest(endpoint + path, { method, headers: { Host: "controller.test", Origin: origin, "Content-Type": "application/json",
        ...(cookies.size ? { Cookie: [...cookies].map(([key, value]) => `${key}=${value}`).join("; ") } : {}), ...headers } }, response => {
        const chunks = []; let bytes = 0;
        response.on("data", chunk => { bytes += chunk.length; if (bytes > 131_072) request.destroy(new Error("Fixture response bound")); else chunks.push(chunk); });
        response.once("error", reject); response.once("end", () => { try { accept({ status: response.statusCode, headers: response.headers, body: JSON.parse(Buffer.concat(chunks).toString("utf8")) }); } catch { reject(new Error("Fixture JSON response")); } });
      });
      request.setTimeout(15_000, () => request.destroy(new Error("Fixture request deadline"))); request.once("error", reject);
      request.end(body === undefined ? undefined : JSON.stringify(body));
    });
    for (const line of response.headers["set-cookie"] ?? []) {
      assert(/;\s*Secure/i.test(line) && /;\s*HttpOnly/i.test(line) && /SameSite=Strict/i.test(line));
      const pair = line.split(";")[0], index = pair.indexOf("=");
      if (/Max-Age=0/i.test(line)) cookies.delete(pair.slice(0, index)); else { cookies.set(pair.slice(0, index), pair.slice(index + 1)); secretValues.add(pair.slice(index + 1)); }
    }
    assert.equal(response.headers["cache-control"], "no-store");
    return { status: response.status, body: response.body };
  } };
};
/** A release directory from package-provider.mjs, or the local build's artifact.json. */
async function providerArtifact(argumentDirectory) {
  // Child npm commands run in the fixture root, so never pass a relative path on.
  const directory = argumentDirectory && resolve(argumentDirectory);
  if (!directory) return JSON.parse(await readFile(join(repository, "dist/private-auth-provider/artifact.json"), "utf8"));
  const provenance = JSON.parse(await readFile(join(directory, PROVIDER_RELEASE_FILES.provenance), "utf8"));
  assert.equal(provenance.kind, "optional-authentication-provider");
  const sums = (await readFile(join(directory, PROVIDER_RELEASE_FILES.checksums), "utf8")).trim().split("\n").map(line => line.split(/\s+/));
  for (const [hash, file] of sums) assert.equal(digest(await readFile(join(directory, file))), hash, `Provider release checksum mismatch: ${file}`);
  assert(sums.some(([hash, file]) => file === provenance.artifact.filename && hash === provenance.artifact.sha256));
  return { path: join(directory, provenance.artifact.filename), sha256: provenance.artifact.sha256, dependencyLockSha256: provenance.dependencyLock.sha256,
    providerId: provenance.provider.id, contract: provenance.provider.contract, implementationVersion: provenance.provider.implementationVersion, source: provenance.source, provenance };
}
/** S1-3 and S1-4 installed evidence: what each step observed, for the report. */
const fenceRecovery = {};
/** The idempotency records of one caller key (any operation and principal): state, attempt and times, never the retained result. */
const idempotencyRecords = key => observe(db => db.prepare(`SELECT state, attempt, created_at, updated_at, expires_at, result_json IS NOT NULL AS retained
  FROM operation_idempotency WHERE idempotency_key=? ORDER BY operation_id, principal`).all(key));
/**
 * S2 (schema step 56): the reserved local operator author. Its ID and kind are OPERATOR_PRINCIPAL_ID and
 * OPERATOR_PRINCIPAL_KIND of src/shared/contracts/operator-provenance.ts; the installed package is checked
 * from outside, so the values are spelled here.
 */
const OPERATOR = "operator";
/**
 * The tables and principal columns that bind a principal to authority (OPERATOR_AUTHORITY_COLUMNS of
 * operator-principal-migration.ts), except `remote_verification_requests`: the operator submits there since step 63. From step 56 none names the reserved author and a guard trigger refuses it.
 */
const OPERATOR_AUTHORITY_COLUMNS = [
  ["principal_credentials", ["principal_id"]], ["account_grants", ["account_id"]], ["knowledge_project_grants", ["principal_id"]],
  ["knowledge_role_bindings", ["principal_id"]], ["remote_principal_project_grants", ["principal_id"]], ["remote_workers", ["principal_id"]],
  ["runtime_delegations", ["principal_id", "sponsor_id"]], ["runtime_human_memberships", ["principal_id"]], ["authentication_provider_subjects", ["principal_id"]],
  ["reservations", ["principal_id"]], ["human_runtime_leases", ["principal_id"]], ["human_runtime_intents", ["principal_id"]],
  ["test_run_requesters", ["principal_id"]], ["human_test_run_requesters", ["principal_id"]], ["human_test_run_intents", ["principal_id"]],
];
/** The step-56 guard triggers: the reserved row's own three and an insert and update guard per authority table. */
const OPERATOR_GUARDS = ["reserved_operator_principal_insert", "reserved_operator_principal_update", "reserved_operator_principal_delete",
  ...OPERATOR_AUTHORITY_COLUMNS.flatMap(([table]) => [`reserved_operator_${table}_insert`, `reserved_operator_${table}_update`])].sort();
/** S2 installed evidence: where the reserved author was checked, the upgrade reviews of it, and the provenance of each checked write. */
const operatorProvenance = { reservedAuthor: [], upgradeReviews: [], writes: [], history: null, offlineKeyedRefusals: [] };
/** Every principal row holding the reserved ID or kind. */
const reservedRows = () => observe(db => db.prepare("SELECT id, kind, status FROM remote_principals WHERE id=? OR kind=? ORDER BY rowid").all(OPERATOR, OPERATOR));
/**
 * Exactly one reserved author: ID and kind `operator`, active, named by no credential, grant, role, worker,
 * lease, requester or provider-subject row, and guarded by every step-56 trigger. Records `label` for the report.
 */
function assertReservedOperator(label) {
  assert.deepEqual(reservedRows(), [{ id: OPERATOR, kind: OPERATOR, status: "active" }], `${label}: exactly one active reserved operator author`);
  observe(db => {
    for (const [table, columns] of OPERATOR_AUTHORITY_COLUMNS) {
      const named = db.prepare(`SELECT count(*) n FROM ${table} WHERE ${columns.map(column => `${column}=?`).join(" OR ")}`).get(...columns.map(() => OPERATOR)).n;
      assert.equal(named, 0, `${label}: no ${table} row names the reserved author`);
    }
    const guards = db.prepare("SELECT name FROM sqlite_master WHERE type='trigger' AND substr(name, 1, 18)='reserved_operator_'").all().map(row => row.name).sort();
    assert.deepEqual(guards, OPERATOR_GUARDS, `${label}: every step-56 guard trigger is installed`);
  });
  operatorProvenance.reservedAuthor.push(label);
}
/** The operator domain of an upgrade inspection's review: `create` without the row, `present` when it exists. Recorded for the report. */
function assertOperatorReview(label, inspection, expected) {
  assert.deepEqual(inspection.review.operator, { principal: expected }, `${label}: the upgrade reviews the reserved author as ${expected}`);
  operatorProvenance.upgradeReviews.push({ label, principal: expected });
}
/** Every stored thread titled `title`, each joined with its Knowledge history entries. */
const threadProvenance = title => observe(db => db.prepare(`SELECT t.id, t.created_by, h.operation, h.principal_id, h.authentication_method
  FROM knowledge_threads t LEFT JOIN knowledge_history h ON h.record_kind='thread' AND h.record_id=t.id WHERE t.title=? ORDER BY t.id, h.id`).all(title));
/**
 * A returned thread is the only stored thread of its title, its stored `created_by` is the returned `createdBy`,
 * and exactly one Knowledge history entry records its creation by `principal` with `method`. Recorded for the report.
 */
function assertThreadAuthor(surface, thread, principal, method) {
  assert.equal(thread.createdBy, principal, `${surface}: the returned author`);
  assert.deepEqual(threadProvenance(thread.title), [{ id: thread.id, created_by: thread.createdBy, operation: "created", principal_id: principal, authentication_method: method }],
    `${surface}: one stored thread whose author and single created history entry match the answer`);
  operatorProvenance.writes.push({ surface, createdBy: [OPERATOR, "installation"].includes(principal) ? principal : "account", method, storedAuthor: "equal", createdEntries: 1 });
}
/** A refused write stored no thread of its title. */
const assertNoThread = (surface, title) => assert.deepEqual(threadProvenance(title), [], `${surface}: the refused write stored no thread`);
/** The history watermark: row count, highest ID and the AUTOINCREMENT sequence. */
const historyWatermark = () => observe(db => ({ rows: db.prepare("SELECT count(*) n FROM knowledge_history").get().n, last: db.prepare("SELECT max(id) m FROM knowledge_history").get().m,
  sequence: db.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_history'").get()?.seq ?? null }));
/** The network installation's method: the installation token in token mode, none in open mode. */
const installationMethod = mode => mode === "token" ? "installation_token" : "none";
/**
 * D3-2b: the Knowledge content checks (package-rbac-knowledge.mjs) on this fixture's own controller, socket, CLI
 * and database. Every primitive is passed as a function, read when a check runs.
 */
const knowledgeChecks = createKnowledgeAcceptance({
  endpoint: () => endpoint, mcpURL: () => mcpURL,
  socket: (operation, body, headers) => socketOperation(operation, body, headers),
  cli: { command: (args, extra) => command(currentCli, args, extra), json: (args, extra) => json(currentCli, args, extra), refusal: (args, extra) => refusal(currentCli, args, extra) },
  observe: read => observe(read), idempotencyRecords: key => idempotencyRecords(key), credentialUsage: id => credentialUsage(id),
  operationRefusal, mutationRefusal, operator: OPERATOR, installationMethod,
});
/**
 * D3-1a account administration on the installed package (dispositions 3.11 and 4.8, rows 11.x). The four account
 * operations require installation `accounts:manage`, never admit an agent and, outside better-auth mode (OPEN-19),
 * answer every valid request with unavailable/accounts_not_enabled after the input and key refusals. MCP lists the
 * account tools only to a full-authority caller (the installation in open and token mode).
 */
const ACCOUNT_OPERATIONS = ["account.list", "account.get", "account.create", "account.disable", "account.enroll", "account.recover", "account.token_issue", "account.token_revoke"];
/**
 * D3-1c adds the two token tools and D3-1d the two provider tools (enrollment and recovery), each listed to full
 * authority only (`M†`) like every account tool.
 */
const ACCOUNT_TOOLS = ["account_create", "account_disable", "account_enroll", "account_get", "account_list", "account_recover", "account_token_issue", "account_token_revoke"];
/**
 * The six project and registration mutations of D3-3b, in operation-ID order. None is `M†`: every caller lists all six,
 * and authorization refuses an agent's call (no role an agent can hold grants projects:create or project:manage).
 */
const PROJECT_MUTATION_TOOLS = ["project_archive", "project_create", "project_restore", "registration_attach", "registration_detach", "registration_move"];
/** The operation IDs of the six mutations, in the same order. */
const PROJECT_MUTATIONS = PROJECT_MUTATION_TOOLS.map(name => name.replace("_", "."));
/** Every caller lists the three ordinary claim tools and the five ordinary runtime tools. */
const CONFIG_TOOLS = ["config_environment_structure_set", "config_environment_values_read", "config_environment_values_set", "config_read", "config_tls_set"];
const PROFILE_TOOLS = ["preset_timeout_set", "profile_delete", "profile_list", "profile_select", "profile_structure_save", "profile_values_read", "profile_values_set"];
const TEST_CONFIG_TOOLS = ["test_preset_assign_profile", "test_preset_list", "test_profile_delete", "test_profile_list", "test_profile_structure_save", "test_profile_values_read", "test_profile_values_set"];
const CLAIM_TOOLS = ["claim_acquire", "claim_release", "claim_renew"];
const RUNTIME_TOOLS = ["runtime_metrics", "runtime_restart", "runtime_start", "runtime_stop", "runtime_switch"];
/** D3-7: the fourteen test-run and queue tools, in operation-ID order. None is `M†`: authorization refuses, not the catalogue. */
const TEST_RUN_TOOLS = ["test_queue_read", "test_queue_set", "test_run_admin_inspect", "test_run_admin_stop", "test_run_cancel", "test_run_compare", "test_run_enqueue",
  "test_run_history_list", "test_run_logs", "test_run_lookup_intent", "test_run_metrics", "test_run_read", "test_run_summary", "test_run_wait"];
const TEST_RUN_OPERATIONS = TEST_RUN_TOOLS.map(name => name.replace(/^(test_run|test_queue)_/, "$1."));
/** D3-7 installed evidence: run IDs, output and commands never enter it. */
const testRunEvidence = { worker: [], offline: [], installation: [], roles: null };
/** D3-8a: the twelve system tools, in operation-ID order. None is `M†`. The groups follow their places in the catalogue. */
const CAPACITY_TOOLS = ["capacity_detail_read", "capacity_read", "capacity_set"], STORAGE_TOOLS = ["storage_cache_delete", "storage_read", "storage_refresh"];
const DIAGNOSTIC_TOOLS = ["diagnostics_mcp", "directory_browse", "godot_web_configure", "godot_web_rebuild", "godot_web_status"];
const SYSTEM_TOOLS = [...CAPACITY_TOOLS, ...DIAGNOSTIC_TOOLS, "runtime_logs_read", ...STORAGE_TOOLS];
const SYSTEM_OPERATIONS = SYSTEM_TOOLS.map(name => name.replace(/^(capacity|diagnostics|directory|godot_web|runtime_logs|storage)_/, "$1."));
/** The removed commands and the whole last line of their refusals. */
const REMOVED_SYSTEM_COMMANDS = Object.freeze([
  [["project", "godot-web", "installed-retired-registration", "--disable"], "project godot-web was removed. Use: system godot_web.configure --input-stdin"],
  [["project", "rebuild-web", "installed-retired-registration"], "project rebuild-web was removed. Use: system godot_web.rebuild --input-stdin"],
  [["mcp", "diagnostics"], "mcp diagnostics was removed. Use: system diagnostics.mcp --input-stdin"],
]);
/** D3-8a installed evidence: no path, log line, address or session label enters it. */
const systemEvidence = { worker: [], offline: [], installation: [], roles: null };
/** D3-8b installed evidence of `events.subscribe`: listeners, modes and callers, never a frame or an ID. */
const eventEvidence = { notServed: [], installation: [], accounts: null };
/** D3-9: the six Vault tools, in operation-ID order. `vault_recover_key` is `M†`. */
const VAULT_TOOLS = ["vault_audit", "vault_import", "vault_list", "vault_read", "vault_recover_key", "vault_update"], VAULT_FULL_AUTHORITY_TOOLS = ["vault_recover_key"];
const VAULT_OPERATIONS = VAULT_TOOLS.map(name => name.replace("_", "."));
/** D3-9 installed evidence: no value, variable name, entry ID or key path enters it. */
const vaultEvidence = { worker: [], offline: [], roles: null };
/** D3-10: the seven export schedule tools, in operation-ID order. None is `M†`. */
const USER_BACKUP_TOOLS = ["user_backup_artifact", "user_backup_overview", "user_backup_save", "user_backup_status", "user_export_recovery_cleanup", "user_export_recovery_list", "user_export_recovery_preview"];
const USER_BACKUP_OPERATIONS = USER_BACKUP_TOOLS.map(name => name.replace(/^(user_backup|user_export)_/, "$1."));
/** D3-10 installed evidence: no ID, path or exported content enters it. */
const userBackupEvidence = { worker: [], offline: [], roles: null };
/** D3-11: the nine installation backup tools, in operation-ID order. None is `M†`; the offline-only rebind has no tool. */
const BACKUP_TOOLS = ["backup_create", "backup_monitor", "backup_overview", "backup_preview", "backup_remote_retry", "backup_remote_reupload", "backup_remote_status", "backup_restore", "backup_status"];
const BACKUP_OFFLINE_ONLY = "backup.remote_rebind", BACKUP_OPERATIONS = [...BACKUP_TOOLS.map(name => name.replace("_", ".")), BACKUP_OFFLINE_ONLY];
/** The request key of the public release's own copy. */
const RELEASED_COPY_KEY = "released-0.1.1-copy";
/** A syntactically valid copy ID that names no copy of the fixture. */
const MISSING_COPY = "backup-00000000-0000-4000-8000-000000000000";
/** D3-11 installed evidence: no ID and no path enters it. */
const backupEvidence = { worker: [], offline: [], roles: null };
/** D3-12: the recovery of a stopped worker; the controller lock is its authority, so it has no tool and no listener. */
const WORKER_RECOVERY_OPERATIONS = ["worker.recovery_inspect", "worker.recovery_reconcile"];
const workerRecoveryEvidence = { worker: [], offline: [] };
/** D3-12: the five remote verification tools, in operation-ID order. None is `M†`: every caller may submit where its role allows. */
const REMOTE_TOOLS = ["remote_verification_cancel", "remote_verification_get", "remote_verification_get_logs", "remote_verification_list", "remote_verification_submit"];
/** `worker_register` is `M†`. The protocol of the worker itself is served on the worker listener alone and has no tool. */
const WORKER_REGISTER_TOOL = "worker_register", WORKER_PROTOCOL = ["worker.poll", "worker.report"];
/** The two paths of protocol 1. */
const RETIRED_WORKER_PATHS = ["/remote-verification/v1/poll", "/remote-verification/v1/report"];
/** The removed commands and the whole last line of their refusals. */
const REMOVED_REMOTE_COMMANDS = Object.freeze([
  [["remote-verification", "provision", "--file", "missing.json"], "remote-verification provision was removed. Use: worker register PROJECT_ID --worker ID --name NAME --preset ID"],
  [["remote-verification", "revoke-token", "--credential-id", "missing"], "remote-verification revoke-token was removed: workers have no tokens of their own. "
    + "Use: account token-revoke ACCOUNT_ID TOKEN_ID (better-auth mode), or auth token rotate (token mode)"],
]);
/** What a worker's own listener does not serve, although it is about workers. */
const REMOTE_OPERATIONS = [...REMOTE_TOOLS.map(name => name.replace("remote_verification_", "remote_verification.")), "worker.register"];
const LOCAL_OPERATION_TOOLS = [...BACKUP_TOOLS, ...CAPACITY_TOOLS, ...CLAIM_TOOLS, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, "knowledge_create_thread", ...PROFILE_TOOLS, "project_archive", "project_create", "project_list", "project_restore", "project_status", "project_wait",
  "project_worktrees", "registration_attach", "registration_detach", "registration_move", ...REMOTE_TOOLS, ...RUNTIME_TOOLS, "runtime_logs_read", "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS,
  ...USER_BACKUP_TOOLS, ...VAULT_TOOLS.filter(name => !VAULT_FULL_AUTHORITY_TOOLS.includes(name))];
/** A better-auth agent lists 121 tools, including all Knowledge tools except approval. */
const OPERATION_TOOLS = withKnowledgeOperationTools(LOCAL_OPERATION_TOOLS, false);
/** D3-1b: the five role tools, like the account tools listed to full authority only (`M†`). */
const ROLE_TOOLS = ["admin_role_grant", "admin_role_revoke", "role_grant", "role_list", "role_revoke"];
const LOCAL_FULL_TOOLS = ["account_create", "account_disable", "account_enroll", "account_get", "account_list", "account_recover", "account_token_issue", "account_token_revoke",
  "admin_role_grant", "admin_role_revoke", ...BACKUP_TOOLS, ...CAPACITY_TOOLS, ...CLAIM_TOOLS, ...CONFIG_TOOLS, ...DIAGNOSTIC_TOOLS, "knowledge_create_thread", ...PROFILE_TOOLS, "project_archive", "project_create", "project_list", "project_restore", "project_status", "project_wait",
  "project_worktrees", "registration_attach", "registration_detach", "registration_move", ...REMOTE_TOOLS, "role_grant", "role_list", "role_revoke", ...RUNTIME_TOOLS, "runtime_logs_read", "session_describe", ...STORAGE_TOOLS, ...TEST_CONFIG_TOOLS, ...TEST_RUN_TOOLS,
  ...USER_BACKUP_TOOLS, ...VAULT_TOOLS, WORKER_REGISTER_TOOL];
assert.deepEqual([...ACCOUNT_TOOLS, ...ROLE_TOOLS, ...VAULT_FULL_AUTHORITY_TOOLS, WORKER_REGISTER_TOOL, ...LOCAL_OPERATION_TOOLS].sort(byOperation), LOCAL_FULL_TOOLS);
/** Full authority lists 137 tools, including all 32 Knowledge tools. */
const FULL_TOOLS = withKnowledgeOperationTools(LOCAL_FULL_TOOLS, true);
assert.equal(LOCAL_FULL_TOOLS.length, 106); assert.equal(LOCAL_OPERATION_TOOLS.length, 91); assert.equal(TEST_RUN_TOOLS.length, 14); assert.equal(SYSTEM_TOOLS.length, 12); assert.equal(BACKUP_TOOLS.length, 9); assert.equal(KNOWLEDGE_CONTENT_TOOLS.length, 26);
assert.equal(KNOWLEDGE_ATTACHMENT_TOOLS.length, 5); assert.equal(RETIRED_LEGACY_KNOWLEDGE.length, 37); assert.equal(PROJECT_MUTATION_TOOLS.length, 6);
assert.deepEqual([...PROJECT_MUTATION_TOOLS].sort(), PROJECT_MUTATION_TOOLS); assert.deepEqual([...LOCAL_OPERATION_TOOLS].sort(byOperation), LOCAL_OPERATION_TOOLS);
assert.equal(FULL_TOOLS.length, 137); assert.equal(OPERATION_TOOLS.length, 121);
assert(PROJECT_MUTATION_TOOLS.every(name => FULL_TOOLS.includes(name) && OPERATION_TOOLS.includes(name)), "Every caller lists the six project mutations.");
/** D3-3c: the one bounded wait, listed to every caller right after project_status (it is not `M†`). */
const PROJECT_WAIT_TOOL = "project_wait";
for (const catalogue of [FULL_TOOLS, OPERATION_TOOLS]) {
  assert.equal(catalogue.indexOf(PROJECT_WAIT_TOOL), catalogue.indexOf("project_status") + 1, "project_wait follows project_status in operation-ID order.");
}
/** Coordination runs on the protocol. Force release and force stop are unavailable on MCP in every mode. */
const FORCE_OPERATIONS = ["claim.force_release", "runtime.force_stop"];
/** D3-8b: the event stream is served on the API listener alone. */
const EVENTS_SUBSCRIBE = "events.subscribe";
/** D3-10b: served on the private socket and offline alone, because their input is a path on this host. */
const TRANSFER_OPERATIONS = ["knowledge.project_export", "knowledge.project_import", "project.create_from_import"];
const REGISTRY_OPERATIONS = 151, COORDINATION_OPERATIONS = 3;
// The single ones are the event stream (API alone), the rebind of the remote repository and the recovery of a worker
// (offline alone), and the worker protocol (worker listener alone).
assert.equal(FULL_TOOLS.length + COORDINATION_OPERATIONS + FORCE_OPERATIONS.length + TRANSFER_OPERATIONS.length + [EVENTS_SUBSCRIBE, BACKUP_OFFLINE_ONLY, ...WORKER_RECOVERY_OPERATIONS, ...WORKER_PROTOCOL].length, REGISTRY_OPERATIONS);
assert.deepEqual(FULL_TOOLS.filter(name => name.startsWith("knowledge_")), KNOWLEDGE_TOOLS, "Full authority lists all 32 Knowledge tools.");
assert.deepEqual(OPERATION_TOOLS.filter(name => name.startsWith("knowledge_")), KNOWLEDGE_TOOLS.filter(name => !KNOWLEDGE_FULL_AUTHORITY_TOOLS.includes(name)),
  "An agent lists the 31 Knowledge tools without the approval.");
assert.equal(OPERATION_TOOLS.filter(name => name.startsWith("knowledge_")).length, 31);
assert(KNOWLEDGE_ATTACHMENT_TOOLS.every(name => OPERATION_TOOLS.includes(name)), "No attachment tool is full authority's alone.");
assert.deepEqual(FULL_TOOLS.filter(name => !OPERATION_TOOLS.includes(name)), [...ACCOUNT_TOOLS, ...ROLE_TOOLS, ...KNOWLEDGE_FULL_AUTHORITY_TOOLS, ...VAULT_FULL_AUTHORITY_TOOLS, WORKER_REGISTER_TOOL].sort(),
  "Only the account, role, approval, Vault key recovery and worker registration tools are full authority's alone.");
knowledgeChecks.evidence.catalogue = { full: FULL_TOOLS.length, agent: OPERATION_TOOLS.length, knowledgeTools: { full: KNOWLEDGE_TOOLS.length, agent: KNOWLEDGE_TOOLS.length - 1 },
  contentTools: KNOWLEDGE_CONTENT_TOOLS.length, attachmentTools: KNOWLEDGE_ATTACHMENT_TOOLS.length, retiredLegacy: RETIRED_LEGACY_KNOWLEDGE.length,
  projectMutationTools: PROJECT_MUTATION_TOOLS.length, registry: { operations: REGISTRY_OPERATIONS, tools: FULL_TOOLS.length, coordination: COORDINATION_OPERATIONS, excludedForce: FORCE_OPERATIONS, transfers: TRANSFER_OPERATIONS, apiOnly: EVENTS_SUBSCRIBE, offlineOnly: [BACKUP_OFFLINE_ONLY, ...WORKER_RECOVERY_OPERATIONS], workerOnly: WORKER_PROTOCOL },
  fullAuthorityOnly: KNOWLEDGE_FULL_AUTHORITY_TOOLS, order: "operation ID" };
/** The operations catalogue of one MCP caller in `mode`: 137 tools for the installation, 121 for a better-auth agent. */
const mcpToolsFor = mode => mode === "better-auth" ? OPERATION_TOOLS : FULL_TOOLS;
/** A syntactically valid account ID that names no principal of the fixture. */
const MISSING_ACCOUNT = "missing-account";
/** A syntactically valid token ID (a lowercase UUID) that names no credential of the fixture. */
const MISSING_TOKEN = "00000000-0000-4000-8000-000000000000";
/** A token ID outside the lowercase grammar: fixed, with hexadecimal letters, so it is never a valid ID by chance. */
const UPPERCASE_TOKEN = "ABCDEF01-2345-4678-89AB-CDEF01234567";
/** The password of every refused enrollment and recovery of the denial matrices: valid, so only a gate can refuse it. */
const matrixPassword = fixturePassword();
/**
 * One valid input of each account operation; `accountId` names the account of get, disable, the provider operations
 * and the token operations.
 */
const accountInputs = accountId => ({ "account.list": {}, "account.get": { accountId }, "account.create": { kind: "agent" }, "account.disable": { accountId },
  "account.enroll": { accountId, email: MATRIX_EMAIL, name: "Refused enrollment", password: matrixPassword }, "account.recover": { accountId, newPassword: matrixPassword },
  "account.token_issue": { accountId }, "account.token_revoke": { accountId, tokenId: MISSING_TOKEN } });
const isProviderOperation = id => id === "account.enroll" || id === "account.recover";
const isAccountMutation = id => id === "account.create" || id === "account.disable" || isProviderOperation(id) || id === "account.token_issue" || id === "account.token_revoke";
/** The operation of one installed `account` CLI verb: `token-issue` is account.token_issue. */
const cliAccountOperation = verb => `account.${verb.replace("-", "_")}`;
/**
 * D3-1d: the protected standard input of `account enroll|recover ID --input-stdin`: the operation input without
 * `accountId`, which only the argument names.
 */
const providerBody = input => { const { accountId, ...body } = input; assert.equal(typeof accountId, "string"); return body; };
/**
 * The installed CLI arguments and standard input of `account enroll` and `account recover` on `accountId`, `extra`
 * appended (a key): the provider rows of the refusal matrices of the connected and the offline CLI.
 */
const cliProviderMatrix = (accountId, extra = []) => [
  [["enroll", accountId, "--input-stdin", ...extra], providerBody(accountInputs(accountId)["account.enroll"])],
  [["recover", accountId, "--input-stdin", ...extra], providerBody(accountInputs(accountId)["account.recover"])],
];
/** The input refusal of a short password: the operation's own parse, before every gate, on every network and socket path. */
const invalidPassword = mutationRefusal("invalid_password", "invalid_request", 400);
/** The CLI's own refusal of protected input it does not send (a short password, or an `accountId` in the object). */
const invalidProviderInput = mutationRefusal("invalid_input", "invalid_request", 400);
const SHORT_PASSWORD = "too-short";
/** A refusal of an account operation: a mutation's with effect not_started, a read's with effect null. */
const accountRefusal = (id, reason, category, status, retry = "none") =>
  isAccountMutation(id) ? mutationRefusal(reason, category, status, retry) : operationRefusal(reason, category, status, retry);
const accountsNotEnabled = id => accountRefusal(id, "accounts_not_enabled", "unavailable", 503);
const invalidAccountKind = mutationRefusal("invalid_account_kind", "invalid_request", 400);
const MCP_TOOL = id => id.replace(".", "_");
/** An MCP refusal, whichever way the SDK carries it: a JSON-RPC error's data, or a tool result marked isError. */
const mcpError = body => body.error ? { error: body.error.data } : body.result?.isError ? body.result.structuredContent : undefined;
/** Every human and agent account row (the stored disabled status is `revoked`), and no retired owner kind. */
const accountRows = () => observe(db => db.prepare("SELECT id, kind, status FROM remote_principals WHERE kind IN ('human','agent','owner') ORDER BY id").all());
/** The stored grants of one account, of every role and scope. */
const accountGrantRows = accountId => observe(db => db.prepare("SELECT role, scope_kind, project_id FROM account_grants WHERE account_id=? ORDER BY rowid").all(accountId));
/** The account audit rows naming `accountId`: event, author, method and the change counts, never a credential. */
const accountAudit = accountId => observe(db => db.prepare(`SELECT event_type AS event, actor, json_extract(details_json,'$.kind') AS kind,
  json_extract(details_json,'$.authenticationMethod') AS method, json_extract(details_json,'$.changed') AS changed,
  json_extract(details_json,'$.revokedTokens') AS revokedTokens, json_extract(details_json,'$.reclaimedSessions') AS reclaimedSessions
  FROM controller_audit_events WHERE event_type IN ('account.created','account.disabled') AND json_extract(details_json,'$.accountId')=? ORDER BY id`).all(accountId));
/**
 * D3-3b: the controller audit rows of the project mutations that name `id`, a project or a registration, in order:
 * event, author and the registration the row is about (null for a project created without one). project.created and
 * registration.attached name their project and registration, registration.moved its registration and both projects,
 * and a detach's project.removed names the removed registration as its `projectId` (the store's legacy row). Never a
 * path or any other detail.
 */
const mutationAudit = id => observe(db => db.prepare(`SELECT event_type AS event, actor,
  CASE event_type WHEN 'project.removed' THEN json_extract(details_json,'$.projectId') WHEN 'registration.moved' THEN json_extract(details_json,'$.registrationId')
    ELSE json_extract(details_json,'$.registration.registrationId') END AS registration
  FROM controller_audit_events WHERE event_type IN ('project.created','registration.attached','registration.moved','project.removed')
  AND ? IN (json_extract(details_json,'$.projectId'), json_extract(details_json,'$.fromProjectId'), json_extract(details_json,'$.toProjectId'),
    json_extract(details_json,'$.registrationId'), json_extract(details_json,'$.registration.registrationId')) ORDER BY id`).all(id));
/**
 * D3-3b: what a refused project mutation must leave as it was: every project with its status and revision, every
 * registration with its parent and mapping version, the mutation audit rows, the Knowledge history and the retained records.
 */
const projectMutationState = () => observe(db => ({
  projects: db.prepare("SELECT id, name, status, revision FROM knowledge_projects ORDER BY id").all(),
  registrations: db.prepare("SELECT id, parent_project_id AS parent, mapping_version AS version FROM projects ORDER BY id").all(),
  audit: db.prepare(`SELECT count(*) n, max(id) m FROM controller_audit_events
    WHERE event_type IN ('project.created','registration.attached','registration.moved','project.removed')`).get(),
  history: db.prepare("SELECT count(*) n, max(id) m FROM knowledge_history").get(),
  records: db.prepare("SELECT count(*) n FROM operation_idempotency").get().n,
}));
/** The project history of one project: operation, author and method, in order. */
const projectHistory = projectId => observe(db => db.prepare(`SELECT operation, principal_id AS principal, authentication_method AS method
  FROM knowledge_history WHERE record_kind='project' AND record_id=? ORDER BY id`).all(projectId));
/** The inputs of the six mutations that name nothing the fixture holds (the worker listener's refusals). */
const MISSING_PROJECT_MUTATION_INPUTS = Object.freeze({
  "project.archive": { projectId: "missing-project", expectedRevision: 1 },
  "project.create": { name: "Never created" },
  "project.restore": { projectId: "missing-project", expectedRevision: 1 },
  "registration.attach": { projectId: "missing-project", name: "Never attached", repositoryPath: "/nonexistent/never-attached", launchPreset: "none" },
  "registration.detach": { registrationId: "missing-registration", expectedMappingVersion: 1 },
  "registration.move": { registrationId: "missing-registration", expectedMappingVersion: 1, destinationProjectId: "missing-project" },
});
/** D3-3b evidence: labels, surfaces and outcomes only, never a path, a token or a record body. */
const projectMutationEvidence = { worker: [], installed: null };
/** The retained account records: caller key, principal and state. */
const accountRecords = () => observe(db => db.prepare("SELECT idempotency_key AS key, principal, state FROM operation_idempotency WHERE operation_id LIKE 'account.%' ORDER BY idempotency_key, principal").all());
/** What nothing but an account write changes: the accounts, every account grant, the account audit and the account records. */
const accountState = () => observe(db => ({
  accounts: db.prepare("SELECT id, kind, status FROM remote_principals ORDER BY id").all(),
  grants: db.prepare("SELECT * FROM account_grants ORDER BY rowid").all(),
  audit: db.prepare("SELECT count(*) n FROM controller_audit_events WHERE event_type LIKE 'account.%'").get().n,
  records: db.prepare("SELECT count(*) n FROM operation_idempotency WHERE operation_id LIKE 'account.%'").get().n,
}));
/** The summary of a newly created account: active, no token, and for a human no enrollment yet. */
const newAccount = (accountId, kind) => ({ accountId, kind, status: "active", enrollment: kind === "human" ? "absent" : null, tokens: [], tokensTruncated: false });
const NO_ROLES = { installation: [], projects: [] };
/**
 * account.get of a new account: no role, and the revision of its installation `admin` role (D3-1b), `0` while that
 * set has never held a grant since schema step 58.
 */
const accountDetail = (accountId, kind, roles = NO_ROLES, adminRevision = "0") => ({ ...newAccount(accountId, kind), roles, adminRevision });
/** D3-1a installed evidence for the report: what each surface observed. Never a credential or a secret. */
const accountEvidence = { fresh: null, conversions: [], refusals: [], operator: [], human: [], agent: [], invalidation: null, catalogues: {} };
/** The owner-continuity record of the database (schema step 57): how its owners were converted, or that it never had one. */
const ownerContinuity = () => observe(db => ({
  record: db.prepare("SELECT origin, owners, identity IS NOT NULL AS identity, plan_hash FROM owner_continuity").all(),
  members: db.prepare("SELECT principal_id, source_status FROM owner_continuity_members ORDER BY principal_id").all(),
}));
/**
 * The accounts domain of an upgrade inspection: `convert` names the owners and the admin decision the plan makes,
 * `recorded` a database whose owners an earlier upgrade converted (no admin derived again), `fresh` one that never had one.
 */
function assertAccountReview(label, inspection, expected) {
  const accounts = inspection.review.accounts;
  assert.equal(accounts.conversion, expected.conversion, `${label}: the account conversion`);
  assert.deepEqual(accounts.owners, expected.owners, `${label}: the owners the upgrade converts`);
  assert.deepEqual(accounts.admin, expected.admin, `${label}: the admin decision`);
  accountEvidence.conversions.push({ label, conversion: accounts.conversion, owners: accounts.owners.length, admin: accounts.admin.decision, reason: accounts.admin.reason ?? null });
}
/** The account list's first page (the default and largest limit, 20) is exactly the stored accounts in ID order. */
function assertAccountList(label, body) {
  const rows = accountRows(), page = rows.slice(0, 20);
  assert(rows.every(row => row.kind !== "owner"), `${label}: no principal keeps the retired owner kind`);
  assert.deepEqual(body.items.map(item => ({ id: item.accountId, kind: item.kind, status: item.status === "disabled" ? "revoked" : item.status })), page, `${label}: the listed accounts`);
  assert.equal(body.nextCursor, rows.length > 20 ? page.at(-1).id : null, `${label}: the list cursor`);
  assert(!JSON.stringify(body).match(/verifier|tokenPrefix|sessionId|subject|wts_|wsi_/), `${label}: the list carries no secret`);
}
/** The audit rows of one account created by `creator` and then disabled by `disabler` (each `{ actor, method }`), counts included. */
const createdThenDisabled = (kind, creator, disabler, { revokedTokens = 0, reclaimedSessions = 0 } = {}) => [
  { event: "account.created", actor: creator.actor, kind, method: creator.method, changed: null, revokedTokens: null, reclaimedSessions: null },
  { event: "account.disabled", actor: disabler.actor, kind, method: disabler.method, changed: 1, revokedTokens, reclaimedSessions },
];
const disabledResult = (accountId, kind, changed = true, revokedTokens = 0, reclaimedSessions = 0) =>
  ({ account: { accountId, kind, status: "disabled" }, changed, revokedTokens, reclaimedSessions, sessionsRemaining: false });
/**
 * D3-1c agent token administration on the installed package (dispositions 3.11 and 4.3; rows 11.8, 11.10, 11.21 and
 * 11.22). account.token_issue and account.token_revoke need installation accounts:manage (a fresh human admin or the
 * local operator), never admit an agent or a worker credential, are never served on the worker listener and retain
 * their results, the issue a receipt only. An agent account holds one active token: an issue replaces it atomically,
 * and only its first answer delivers the token, once, as `wts_<lowercase uuid>_<64 lowercase hex>`.
 */
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const tokenNotFound = mutationRefusal("token_not_found", "not_found", 404);
const accountNotFound = mutationRefusal("account_not_found", "not_found", 404);
const invalidTokenRecipient = mutationRefusal("invalid_token_recipient", "invalid_request", 400);
const accountDisabled = mutationRefusal("account_disabled", "conflict", 409);
/** Every token account.token_issue delivered in this run: `{ id, token, receipt }`. */
const issuedTokens = [];
/**
 * A first account.token_issue answer: exactly the receipt and the token, in the token format, for `accountId` with
 * `expiresAt`. Records the token and its secret part as leak needles and returns `{ id, token, receipt }`.
 */
function delivered(value, accountId, expiresAt = null) {
  assert.deepEqual(Object.keys(value).sort(), ["accountId", "expiresAt", "token", "tokenId"], "The first answer is the receipt and the token, nothing else.");
  assert.equal(value.accountId, accountId); assert.match(value.tokenId, UUID, "The token ID is a lowercase UUID."); assert.equal(value.expiresAt, expiresAt);
  assert.match(value.token, new RegExp(`^wts_${value.tokenId}_[0-9a-f]{64}$`), "The token is wts_<token ID>_<64 lowercase hex>.");
  secretValues.add(value.token); tokenNeedles.add(value.token); tokenNeedles.add(value.token.slice(-64));
  // The controller may have written the token before it became a needle: its retained output is checked now.
  if (controllerOutputHolds(value.token) || controllerOutputHolds(value.token.slice(-64))) controllerTokenLeak = true;
  const issued = { id: value.tokenId, token: value.token, receipt: { accountId, tokenId: value.tokenId, expiresAt } };
  issuedTokens.push(issued); return issued;
}
/** An agent token the released package issued (identity issue-agent-token): `{ id, token }`. */
const legacyIssued = value => ({ id: value.credential.id, token: value.token });
/** A replay of account.token_issue: exactly the receipt of `issued`, never a `token` key. */
function assertReceipt(value, issued, label) {
  assert.deepEqual(value, issued.receipt, `${label}: the replay is the original receipt`);
  assert(!Object.prototype.hasOwnProperty.call(value, "token"), `${label}: the replay carries no token`);
}
/** The released token metadata of one account (account.get through the installed CLI), sorted by token ID. */
const tokenSummaries = async accountId => byToken((await json(currentCli, ["account", "get", accountId])).account.tokens
  .map(({ tokenId, label, status, expiresAt }) => ({ tokenId, label, status, expiresAt })));
const tokenSummary = (tokenId, label, status, expiresAt = null) => ({ tokenId, label, status, expiresAt });
const byToken = list => [...list].sort((a, b) => a.tokenId < b.tokenId ? -1 : 1);
/** The active credentials of one principal: an agent account holds at most one. */
const activeCredentials = principalId => observe(db => db.prepare("SELECT id FROM principal_credentials WHERE principal_id=? AND status='active' ORDER BY id").all(principalId).map(row => row.id));
/** The token audit rows naming `accountId`: event, author, method, token, expiry and the replaced count, never a secret. */
const tokenAudit = accountId => observe(db => db.prepare(`SELECT event_type AS event, actor, json_extract(details_json,'$.authenticationMethod') AS method,
  json_extract(details_json,'$.tokenId') AS tokenId, json_extract(details_json,'$.expiresAt') AS expiresAt, json_extract(details_json,'$.revokedTokens') AS revokedTokens
  FROM controller_audit_events WHERE event_type IN ('account.token_issued','account.token_revoked') AND json_extract(details_json,'$.accountId')=? ORDER BY id`).all(accountId));
/** An issue's audit row names the issued token and counts the tokens it replaced; a revoke's names only the token. A redundant revoke writes none. */
const tokenIssued = (author, tokenId, revokedTokens, expiresAt = null) => ({ event: "account.token_issued", actor: author.actor, method: author.method, tokenId, expiresAt, revokedTokens });
const tokenRevoked = (author, tokenId) => ({ event: "account.token_revoked", actor: author.actor, method: author.method, tokenId, expiresAt: null, revokedTokens: null });
/** What only an account or token write changes: the account state and every credential's owner, kind and status. */
const tokenState = () => ({ ...accountState(), credentials: observe(db => db.prepare("SELECT id, principal_id, kind, status FROM principal_credentials ORDER BY id").all()) });
/** An input refusal of a token mutation: invalid_request before any effect. Returns the reason for the report. */
function assertInvalidTokenInput(reply, label) {
  assert.equal(reply.status, 400, `${label}: refused as input`);
  assert.deepEqual([reply.body.error.category, reply.body.error.status, reply.body.error.effect, reply.body.error.retry], ["invalid_request", 400, "not_started", "none"], `${label}: before any effect`);
  return reply.body.error.reason;
}
/** D3-12 installed evidence: no ID, commit, path or credential enters it. */
const remoteEvidence = { notServed: [], removedCommands: null, protocol: null, exposure: null, modeChange: null, modes: {} };
/** D3-1c installed evidence for the report: what each step observed. Never a token or its secret part. */
const tokenEvidence = { seeding: null, offline: [], issuedOffline: null, lifecycle: null, removed: null, leaks: [], modeBoundary: [] };
/**
 * No delivered token, nor its secret part, is stored or written anywhere the fixture can read: the database file and
 * its WAL, a copy of the database, any retained record or audit row, or the controller's output.
 */
async function assertNoTokenLeak(label) {
  assert(tokenNeedles.size > 0, `${label}: tokens were delivered`);
  const files = ["state.sqlite3", "state.sqlite3-wal"].map(name => join(directoryArgs[1], name)), copy = join(root, `token-leak-${randomUUID()}.sqlite3`);
  const source = new native.Database(files[0], { readonly: true }); try { await source.backup(copy); } finally { source.close(); }
  try {
    for (const path of [...files, copy]) {
      let bytes; try { bytes = await readFile(path); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      const text = bytes.toString("latin1"), place = path === copy ? "a copy of the database" : path.slice(path.lastIndexOf("/") + 1);
      for (const needle of tokenNeedles) assert(!text.includes(needle), `${label}: ${place} holds no delivered token`);
    }
  } finally { await rm(copy, { force: true }); }
  const rows = observe(db => JSON.stringify([db.prepare("SELECT * FROM operation_idempotency").all(), db.prepare("SELECT * FROM controller_audit_events").all()]));
  for (const needle of tokenNeedles) assert(!rows.includes(needle), `${label}: no retained record or audit row holds a delivered token`);
  assert(!controllerTokenLeak, `${label}: the controller wrote no delivered token`);
  for (const needle of tokenNeedles) assert(!controllerOutputHolds(needle), `${label}: the controller's output holds no delivered token`);
  tokenEvidence.leaks.push({ label, tokens: issuedTokens.length, places: ["state.sqlite3", "state.sqlite3-wal", "database copy", "operation_idempotency", "controller_audit_events", "controller output"], found: 0 });
}
/**
 * D3-1d human enrollment and recovery on the installed package (dispositions 3.11, 4.3 and 4.8; rows 11.35 and 11.36).
 * account.enroll and account.recover need installation accounts:manage and a fresh login (the local operator is
 * exempt), are human-only, never on the worker listener, better-auth only (accounts_not_enabled otherwise, after the
 * input and key refusals), retain their result and release, retain and replay exactly the receipt
 * `{ accountId, revision }`. The revision is recorded with the trusted author in the provider's audit event of the
 * change. Neither grants a role or issues a session; a recovery ends every session of its target. `auth provider
 * enroll` and `auth provider recover` are removed: `auth provider` keeps status and configure only.
 */
/** The provider audit rows naming `accountId`: event, author, method and revision. Never a subject, address or password. */
const providerAudit = accountId => observe(db => db.prepare(`SELECT event_type AS event, actor, json_extract(details_json,'$.authenticationMethod') AS method,
  json_extract(details_json,'$.revision') AS revision FROM controller_audit_events
  WHERE event_type LIKE 'authentication.provider.%' AND json_extract(details_json,'$.principalId')=? ORDER BY id`).all(accountId));
/** The audit row of an enrollment by `author` (`{ actor, method }`) with the receipt's `revision`. */
const provisioned = (author, revision) => ({ event: "authentication.provider.account_provisioned", actor: author.actor, method: author.method, revision });
/** The audit rows of a recovery, sorted by event: the password, and with `reset` the factors, in the same change. */
const recoveredRows = (author, revision, reset = false) => byEvent([{ event: "authentication.provider.password_recovered", actor: author.actor, method: author.method, revision },
  ...(reset ? [{ event: "authentication.provider.factors_reset", actor: author.actor, method: author.method, revision }] : [])]);
const byEvent = rows => [...rows].sort((a, b) => a.event < b.event ? -1 : a.event > b.event ? 1 : 0);
/** The rows `providerAudit(accountId)` gained since `before` (an earlier read of it), sorted by event. */
const providerAuditSince = (accountId, before) => {
  const now = providerAudit(accountId);
  assert.deepEqual(now.slice(0, before.length), before, "Provider audit rows are only ever appended.");
  return byEvent(now.slice(before.length));
};
/** A first answer or a replay: exactly the receipt of a change of `accountId`, with a 32-hex revision. */
function providerReceipt(value, accountId, label) {
  assert.deepEqual(Object.keys(value).sort(), ["accountId", "revision"], `${label}: the answer is exactly accountId and revision`);
  assert.equal(value.accountId, accountId, `${label}: the receipt names the account`); assert.match(value.revision, REVISION_HEX, `${label}: a 32-hex revision`);
  for (const needle of [...passwordNeedles, ...enrollmentNeedles]) assert(!JSON.stringify(value).includes(needle), `${label}: the receipt carries no input`);
  return value;
}
/**
 * What only an enrollment or a recovery changes: the provider mappings, the provider's users and password columns (as
 * digests, never copied), the factor rows and the provider audit rows. Sessions are left out: a sign-in adds one.
 */
const providerState = () => observe(db => ({
  subjects: db.prepare("SELECT provider_id, subject, principal_id, status, linked_at, revoked_at FROM authentication_provider_subjects ORDER BY provider_id, subject").all(),
  users: digest(JSON.stringify(db.prepare('SELECT "id", "email", "twoFactorEnabled" FROM "authentication_ba_user" ORDER BY "id"').all())),
  passwords: digest(JSON.stringify(db.prepare('SELECT "id", "userId", "password" FROM "authentication_ba_account" ORDER BY "id"').all())),
  factors: db.prepare('SELECT (SELECT count(*) FROM "authentication_ba_two_factor") + (SELECT count(*) FROM "authentication_ba_passkey") AS n').get().n,
  audit: db.prepare("SELECT count(*) n FROM controller_audit_events WHERE event_type LIKE 'authentication.provider.%'").get().n,
}));
/** The provider subject of `accountId`'s active mapping, and its factor rows. */
const activeSubject = accountId => observe(db => db.prepare("SELECT subject FROM authentication_provider_subjects WHERE principal_id=? AND status='active' AND revoked_at IS NULL").get(accountId)?.subject);
const factorRows = subject => observe(db => ({
  totp: db.prepare('SELECT count(*) n FROM "authentication_ba_two_factor" WHERE "userId"=?').get(subject).n,
  passkeys: db.prepare('SELECT count(*) n FROM "authentication_ba_passkey" WHERE "userId"=?').get(subject).n,
  enabled: Number(db.prepare('SELECT "twoFactorEnabled" AS enabled FROM "authentication_ba_user" WHERE "id"=?').get(subject).enabled),
}));
/** The installation admins: account IDs holding the installation admin role. */
const installationAdmins = () => observe(db => db.prepare("SELECT account_id FROM account_grants WHERE role='admin' AND scope_kind='installation' ORDER BY account_id").all().map(row => row.account_id));
const subjectConflict = mutationRefusal("subject_conflict", "conflict", 409), notLinked = mutationRefusal("not_linked", "conflict", 409);
const emailInUse = mutationRefusal("email_in_use", "conflict", 409), idempotencyConflict = mutationRefusal("idempotency_conflict", "conflict", 409);
/** D3-1d installed evidence for the report: what each step observed. Never a password, an address or a subject. */
const providerEvidence = { retired: null, operatorFirst: null, refusals: [], admin: null, selfRecovery: null, lastAdmin: null, factors: null, quarantine: null, leaks: [] };
/**
 * No fixture password is stored or written anywhere the fixture can read: the database file and its WAL, a copy of the
 * database, any retained record or audit row, or any controller's output. No retained record or provider audit row
 * holds an enrollment address or name either (the provider's own user table holds the address, as it must).
 */
async function assertNoProviderSecretLeak(label) {
  const files = ["state.sqlite3", "state.sqlite3-wal"].map(name => join(directoryArgs[1], name)), copy = join(root, `password-leak-${randomUUID()}.sqlite3`);
  const source = new native.Database(files[0], { readonly: true }); try { await source.backup(copy); } finally { source.close(); }
  try {
    for (const path of [...files, copy]) {
      let bytes; try { bytes = await readFile(path); } catch (error) { if (error.code === "ENOENT") continue; throw error; }
      const text = bytes.toString("latin1"), place = path === copy ? "a copy of the database" : path.slice(path.lastIndexOf("/") + 1);
      for (const needle of passwordNeedles) assert(!text.includes(needle), `${label}: ${place} holds no fixture password`);
    }
  } finally { await rm(copy, { force: true }); }
  const rows = observe(db => JSON.stringify([db.prepare("SELECT * FROM operation_idempotency").all(), db.prepare("SELECT * FROM controller_audit_events").all()]));
  for (const needle of passwordNeedles) assert(!rows.includes(needle), `${label}: no retained record or audit row holds a fixture password`);
  // Sign-in and earlier releases' events are not the provider operations' to judge: the address check covers every
  // retained record and every provider audit row.
  const provided = observe(db => JSON.stringify([db.prepare("SELECT * FROM operation_idempotency").all(),
    db.prepare("SELECT * FROM controller_audit_events WHERE event_type LIKE 'authentication.provider.%'").all()]));
  for (const needle of enrollmentNeedles) assert(!provided.includes(needle), `${label}: no retained record or provider audit row holds an enrollment address or name`);
  assert(!controllerPasswordLeak, `${label}: no controller wrote a fixture password`);
  for (const needle of passwordNeedles) assert(!controllerOutputHolds(needle), `${label}: the controller's output holds no fixture password`);
  providerEvidence.leaks.push({ label, passwords: passwordNeedles.size, places: ["state.sqlite3", "state.sqlite3-wal", "database copy", "operation_idempotency", "controller_audit_events", "controller output"], found: 0 });
}
/**
 * D3-1b role administration on the installed package (dispositions 3.11 and 4.8; rows 11.12 to 11.20 and 11.29 to
 * 11.34). role.list, role.grant and role.revoke need roles:manage on the project; admin_role.grant and
 * admin_role.revoke need installation accounts:manage, which no project role yields. Every one is human-only, never
 * on the worker listener, retains its mutations and, outside better-auth mode, answers accounts_not_enabled after the
 * input and key refusals. Each mutation is a compare-and-set on a role revision: `0` for a set that has never held a
 * grant since schema step 58, otherwise 32 opaque hex digits that every change of the set replaces.
 */
const ROLE_OPERATIONS = ["admin_role.grant", "admin_role.revoke", "role.grant", "role.list", "role.revoke"];
const REVISION_HEX = /^[0-9a-f]{32}$/;
const isRoleMutation = id => id !== "role.list";
/** One valid input of each role operation on `projectId` for `accountId`, decided on revision `0`. */
const roleInputs = (projectId, accountId) => ({
  "role.list": { projectId }, "role.grant": { projectId, accountId, role: "reader", expectedRevision: "0" },
  "role.revoke": { projectId, accountId, role: "reader", expectedRevision: "0" },
  "admin_role.grant": { accountId, expectedRevision: "0" }, "admin_role.revoke": { accountId, expectedRevision: "0" },
});
/** The denial matrices name a missing project and account: no refusal there can be mistaken for an effect. */
const MISSING_ROLE_INPUTS = roleInputs("missing-project", MISSING_ACCOUNT);
/** A refusal of a role operation: a mutation's with effect not_started, the read's with effect null. */
const roleRefusal = (id, reason, category, status, retry = "none") =>
  isRoleMutation(id) ? mutationRefusal(reason, category, status, retry) : operationRefusal(reason, category, status, retry);
const rolesNotEnabled = id => roleRefusal(id, "accounts_not_enabled", "unavailable", 503);
/** The input refusal that precedes every gate: `admin` is never a project role. */
const invalidRole = mutationRefusal("invalid_role", "invalid_request", 400);
const invalidRecipient = mutationRefusal("invalid_role_recipient", "invalid_request", 400);
const revisionConflict = mutationRefusal("role_revision_conflict", "conflict", 409);
const permissionDenied = id => roleRefusal(id, "permission_denied", "forbidden", 403);
/** The installed CLI arguments of one role operation: `role list|grant|revoke` or `admin-role grant|revoke`. */
function roleArgs(id, input, key) {
  const [family, verb] = id.split(".");
  const args = family === "admin_role" ? ["admin-role", verb, input.accountId]
    : verb === "list" ? ["role", "list", input.projectId] : ["role", verb, input.projectId, input.accountId, input.role];
  if (isRoleMutation(id)) args.push("--expected-revision", input.expectedRevision);
  if (key) args.push("--idempotency-key", key);
  return args;
}
/** A role change as every role mutation releases it; `projectId` null and role `admin` for the installation role. */
const roleChange = (projectId, accountId, role, granted, changed, revision) => ({ projectId, accountId, role, granted, changed, revision });
const ROLE_EVENTS = "('role.granted','role.revoked','admin_role.granted','admin_role.revoked')";
const ROLE_MUTATIONS_SQL = "('role.grant','role.revoke','admin_role.grant','admin_role.revoke')";
/** What only a role write changes: every account grant, every role revision, the role audit rows and the retained role records. */
const roleState = () => observe(db => ({
  grants: db.prepare("SELECT account_id, role, scope_kind, project_id FROM account_grants ORDER BY account_id, role, scope_kind, project_id").all(),
  revisions: db.prepare("SELECT scope_kind, subject_id, revision FROM role_revisions ORDER BY scope_kind, subject_id").all(),
  audit: db.prepare(`SELECT count(*) n FROM controller_audit_events WHERE event_type IN ${ROLE_EVENTS}`).get().n,
  records: db.prepare(`SELECT count(*) n FROM operation_idempotency WHERE operation_id IN ${ROLE_MUTATIONS_SQL}`).get().n,
}));
/** The role audit rows naming `accountId`: event, author, method, kind, role and project, never a credential. */
const roleAudit = accountId => observe(db => db.prepare(`SELECT event_type AS event, actor, json_extract(details_json,'$.kind') AS kind,
  json_extract(details_json,'$.role') AS role, json_extract(details_json,'$.projectId') AS projectId, json_extract(details_json,'$.authenticationMethod') AS method
  FROM controller_audit_events WHERE event_type IN ${ROLE_EVENTS} AND json_extract(details_json,'$.accountId')=? ORDER BY id`).all(accountId));
const roleEvent = (event, author, kind, role, projectId = null) => ({ event, actor: author.actor, kind, role, projectId, method: author.method });
/** The retained role records of the caller keys `keys`: key, principal and state. */
const roleRecords = keys => observe(db => db.prepare(`SELECT idempotency_key AS key, principal, state FROM operation_idempotency
  WHERE operation_id IN ${ROLE_MUTATIONS_SQL} ORDER BY idempotency_key, principal`).all()).filter(row => keys.includes(row.key));
/** The credentials of one principal with their use times: no operations-surface call records a use (D3-1 addendum). */
const credentialUsage = principalId => observe(db => db.prepare("SELECT id, status, last_used_at FROM principal_credentials WHERE principal_id=? ORDER BY id").all(principalId));
/** The project permissions of the reader and operator roles, sorted (contract v1 role table). */
const READER_PERMISSIONS = ["attachments:read", "config:read", "knowledge:read", "logs:read", "project:read", "storage:read", "tests:read"];
const OPERATOR_PERMISSIONS = [...READER_PERMISSIONS, "attachments:write", "claims:manage", "knowledge:write", "profiles:select", "runtime:control", "tests:run"].sort();
/** D3-1b installed evidence for the report: what each step observed. Never a credential or a secret. */
const roleEvidence = { refusals: [], offline: null, firstAdmin: null, lastAdmin: null, agent: null, scopedReads: [], concurrent: null, removed: null, reprovisioned: null };
/**
 * The role case: the project the operator-created agent is granted on, its hidden neighbour, that agent (its ID, its
 * normally issued token and the credential's use record at issuance) and a second, zero-role agent. Set once the agent exists.
 */
let roleFixture = null;
/** CLI usage errors of the role commands: exit 1, nothing on stdout, the usage on stderr, before any store is opened. */
async function roleUsage(label) {
  for (const args of [["role", "grant", "missing-project", MISSING_ACCOUNT, "reader"], ["admin-role", "revoke", MISSING_ACCOUNT], ["role", "list"],
    ["role", "list", "missing-project", "--idempotency-key", "read-key"], ["role", "set", "missing-project"]]) {
    const result = await command(currentCli, args);
    assert.equal(result.code, 1, `${label}: ${args.join(" ")} is refused`); assert.equal(result.stdout, "");
    assert(result.stderr.includes("Usage: role list PROJECT_ID"), `${label}: ${args.join(" ")} is a usage error`);
  }
}
/**
 * D3-1b on the private socket, raw and through the connected CLI (the reserved operator, by local_socket). Outside
 * better-auth mode every valid request is accounts_not_enabled, keyed or not, after the input refusal; in it the
 * operator still cannot tell a missing project or account from a hidden one, and a read agrees on both paths.
 */
async function rolesOverSocket(mode) {
  const before = roleState();
  if (mode !== "better-auth") {
    for (const id of ROLE_OPERATIONS) {
      const input = MISSING_ROLE_INPUTS[id];
      assert.deepEqual(await socketOperation(id, input), { status: 503, body: rolesNotEnabled(id) }, `unix/${mode} ${id}`);
      assert.deepEqual(await refusal(currentCli, roleArgs(id, input)), rolesNotEnabled(id), `cli-socket/${mode} ${id}`);
      if (!isRoleMutation(id)) continue;
      assert.deepEqual(await socketOperation(id, input, { "Idempotency-Key": `installed-unix-role-${mode}` }), { status: 503, body: rolesNotEnabled(id) }, `unix/${mode} keyed ${id}`);
      assert.deepEqual(await refusal(currentCli, roleArgs(id, input, `installed-cli-role-${mode}`)), rolesNotEnabled(id), `cli-socket/${mode} keyed ${id}`);
    }
    // The input refusal precedes the mode gate on both paths.
    const notProjectRole = { ...MISSING_ROLE_INPUTS["role.grant"], role: "admin" };
    assert.deepEqual(await socketOperation("role.grant", notProjectRole), { status: 400, body: invalidRole });
    assert.deepEqual(await refusal(currentCli, roleArgs("role.grant", notProjectRole)), invalidRole);
    await roleUsage(`cli-socket/${mode}`);
    assert.deepEqual(roleState(), before, `unix/${mode}: the refused role requests wrote nothing`);
    roleEvidence.refusals.push({ surfaces: ["unix", "cli-socket"], mode, reason: "accounts_not_enabled", keyed: "accounts_not_enabled", inputFirst: "invalid_role", usage: "refused", written: false });
    return;
  }
  for (const id of ["role.list", "role.grant", "role.revoke"]) {
    assert.deepEqual(await socketOperation(id, MISSING_ROLE_INPUTS[id]), { status: 404, body: roleRefusal(id, "resource_not_found", "not_found", 404) }, `unix/better-auth ${id} on a missing project`);
  }
  assert.deepEqual(await socketOperation("admin_role.grant", MISSING_ROLE_INPUTS["admin_role.grant"]), { status: 404, body: mutationRefusal("account_not_found", "not_found", 404) });
  const projectId = firstProjectId(), listed = await json(currentCli, ["role", "list", projectId]);
  assert.equal(listed.projectId, projectId); assert.match(listed.revision, /^(?:0|[0-9a-f]{32})$/);
  assert.deepEqual(await socketOperation("role.list", { projectId }), { status: 200, body: listed }, "The socket lists what the CLI lists.");
  await roleUsage("cli-socket/better-auth");
  assert.deepEqual(roleState(), before, "unix/better-auth: the refused role requests and the reads wrote nothing");
  roleEvidence.refusals.push({ surfaces: ["unix", "cli-socket"], mode, actor: "operator", missing: ["resource_not_found", "account_not_found"], read: "role.list agrees on both paths", written: false });
}
/**
 * D3-1b under the offline controller lock (the reserved operator, by local_lock). A keyed mutation is
 * idempotency_unavailable before the mode gate in every mode, and the input refusal precedes the gate. Outside
 * better-auth mode every valid request is accounts_not_enabled. In it the operator reads the role case's project at
 * revision 0 (no set change since step 58), is refused an agent admin and a maintainer agent, grants the operator-created
 * agent `reader` and revokes it: the set is empty again, but 0 and the grant's revision are both stale (ABA).
 */
async function rolesOffline(mode) {
  const before = roleState(), project = firstProjectId(), inputs = roleInputs(project, MISSING_ACCOUNT);
  for (const id of ROLE_OPERATIONS.filter(isRoleMutation)) {
    const keyed = await command(currentCli, roleArgs(id, inputs[id], `installed-offline-role-${mode}`));
    assert.equal(keyed.code, 1); assert.equal(keyed.stdout, "");
    assert.equal(keyed.stderr, `${JSON.stringify(mutationRefusal("idempotency_unavailable", "unavailable", 503))}\n`, `cli-offline/${mode}: keyed ${id}`);
  }
  assert.deepEqual(await refusal(currentCli, roleArgs("role.grant", { ...inputs["role.grant"], role: "admin" })), invalidRole);
  if (mode !== "better-auth") {
    for (const id of ROLE_OPERATIONS) assert.deepEqual(await refusal(currentCli, roleArgs(id, inputs[id])), rolesNotEnabled(id), `cli-offline/${mode} ${id}`);
    assert.deepEqual(roleState(), before, `cli-offline/${mode}: the refused role requests wrote nothing`);
    roleEvidence.refusals.push({ surfaces: ["cli-offline"], mode, reason: "accounts_not_enabled", keyed: "idempotency_unavailable", inputFirst: "invalid_role", written: false });
    return;
  }
  const { projectId, agent } = roleFixture, lock = { actor: OPERATOR, method: "local_lock" };
  assert.deepEqual(await json(currentCli, ["role", "list", projectId]), { projectId, revision: "0", items: [], nextCursor: null }, "A project whose roles never changed reads revision 0.");
  assert.deepEqual(await refusal(currentCli, ["admin-role", "grant", agent.id, "--expected-revision", "0"]), invalidRecipient, "admin is a human role");
  assert.deepEqual(await refusal(currentCli, ["role", "grant", projectId, agent.id, "maintainer", "--expected-revision", "0"]), invalidRecipient, "maintainer is a human role");
  assert.deepEqual(await refusal(currentCli, ["admin-role", "grant", MISSING_ACCOUNT, "--expected-revision", "0"]), mutationRefusal("account_not_found", "not_found", 404));
  assert.deepEqual(roleState(), before, "cli-offline/better-auth: the refused role requests wrote nothing");
  const granted = await json(currentCli, ["role", "grant", projectId, agent.id, "reader", "--expected-revision", "0"]);
  assert.match(granted.revision, REVISION_HEX); assert.deepEqual(granted, roleChange(projectId, agent.id, "reader", true, true, granted.revision));
  assert.deepEqual(await json(currentCli, ["role", "list", projectId]),
    { projectId, revision: granted.revision, items: [{ accountId: agent.id, kind: "agent", status: "active", roles: ["reader"] }], nextCursor: null });
  const revoked = await json(currentCli, ["role", "revoke", projectId, agent.id, "reader", "--expected-revision", granted.revision]);
  assert.match(revoked.revision, REVISION_HEX); assert.notEqual(revoked.revision, granted.revision);
  assert.deepEqual(revoked, roleChange(projectId, agent.id, "reader", false, true, revoked.revision));
  for (const stale of ["0", granted.revision]) {
    assert.deepEqual(await refusal(currentCli, ["role", "grant", projectId, agent.id, "reader", "--expected-revision", stale]), revisionConflict, `revision ${stale === "0" ? "0" : "of the grant"} is stale (ABA)`);
  }
  assert.deepEqual(await json(currentCli, ["role", "revoke", projectId, agent.id, "reader", "--expected-revision", revoked.revision]),
    roleChange(projectId, agent.id, "reader", false, false, revoked.revision), "A redundant revoke changes nothing and keeps the revision.");
  assert.deepEqual(await json(currentCli, ["role", "list", projectId]), { projectId, revision: revoked.revision, items: [], nextCursor: null });
  assert.deepEqual(roleAudit(agent.id), [roleEvent("role.granted", lock, "agent", "reader", projectId), roleEvent("role.revoked", lock, "agent", "reader", projectId)],
    "One audit row per change, by the operator under the lock; the refusals and the redundant revoke are not audited.");
  const after = roleState();
  assert.equal(after.records, before.records, "Offline role writes retain no record."); assert.deepEqual(after.grants, before.grants);
  roleFixture.offlineRevision = revoked.revision;
  roleEvidence.offline = { actor: "operator/local_lock", start: "0", recipients: ["admin to an agent: invalid_role_recipient", "maintainer to an agent: invalid_role_recipient"],
    missingAccount: "account_not_found", granted: "reader", revoked: true, aba: ["0", "grant revision"], redundantRevoke: "changed false, revision kept", audit: 2, records: 0 };
}
/** HTTP operations with a bearer credential and an optional Idempotency-Key. */
const bearerCall = secret => async (operation, input, key) => {
  const reply = await fetch(endpoint + `/api/operations/${operation}`, { method: "POST", headers: { "Content-Type": "application/json",
    ...(key ? { "Idempotency-Key": key } : {}), ...(secret ? { Authorization: `Bearer ${secret}` } : {}) }, body: JSON.stringify(input) });
  return { status: reply.status, body: await reply.json() };
};
/** knowledge.create_thread over the operations MCP endpoint as one JSON-RPC request with the reserved key argument. */
const mcpThreadCall = async (secret, input, key, id = 41) => (await fetch(mcpURL, { method: "POST",
  headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${secret}` },
  body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name: "knowledge_create_thread", arguments: { ...input, idempotencyKey: key } } }) })).json();
/** The threads one account created. */
const threadsBy = accountId => observe(db => db.prepare("SELECT count(*) n FROM knowledge_threads WHERE created_by=?").get(accountId).n);
/**
 * Project reads of an agent holding one project role. It sees exactly that project: when the linked registration is
 * its child (in both lanes: attached by projects attach in the fresh lane, linked by the accepted upgrade links after
 * an upgrade), that registration with the real worktrees (path, branch, head, dirty state), otherwise no registration.
 * The neighbouring project answers exactly like a missing one, and nothing it answers names a neighbouring path.
 */
async function scopedRepositoryReads(label, read, projectId, neighbourId) {
  const linked = observe(db => db.prepare("SELECT parent_project_id p FROM projects WHERE id=?").get(repositories.linked)?.p) === projectId;
  roleEvidence.scopedReads.push({ label, lane: linked ? (repositories.upgradeLinks ? "linked by accepted upgrade links" : "attached by projects attach") : "no registration",
    visible: 1, neighbour: "hidden" });
  const listed = await read("project.list", { limit: 50 });
  assert.equal(listed.status, 200, `${label}: project.list`);
  assert.deepEqual(listed.body.items.map(item => item.projectId), [projectId], `${label}: exactly the granted project is listed`);
  assert.equal(listed.body.nextCursor, null);
  const item = listed.body.items[0];
  assert.deepEqual(item.registrations.map(entry => [entry.registrationId, entry.worktreePath]), linked ? [[repositories.linked, repositories.main]] : []);
  const missing = { worktrees: await read("project.worktrees", { projectId: "missing-project" }), status: await read("project.status", { projectId: "missing-project" }) };
  for (const value of Object.values(missing)) { assert.equal(value.status, 404); assert.deepEqual(value.body, operationRefusal("resource_not_found", "not_found", 404, "none")); }
  for (const [operation, expected] of [["project.worktrees", missing.worktrees], ["project.status", missing.status]]) {
    assert.deepEqual(await read(operation, { projectId: neighbourId }), expected, `${label}: the neighbour's ${operation} is refused like a missing project`);
  }
  const worktrees = await read("project.worktrees", { projectId }), status = await read("project.status", { projectId });
  assert.equal(worktrees.status, 200, `${label}: project.worktrees`); assert.equal(status.status, 200, `${label}: project.status`);
  assert.deepEqual(worktrees.body, { projectId, registrationsTruncated: false, registrations: linked
    ? [{ registrationId: repositories.linked, discovery: "complete", worktreesTruncated: false,
      worktrees: [tree(repositories.main, "main", repositories.head, false), tree(repositories.feature, "feature", repositories.head, true)] }] : [] });
  assert.equal(status.body.projectId, projectId);
  assert.deepEqual(status.body.registrations.map(entry => [entry.registrationId, entry.selectedWorktreePath ?? entry.worktreePath]), linked ? [[repositories.linked, repositories.main]] : []);
  assertWithoutPaths([listed.body, worktrees.body, status.body], linked ? [repositories.neighbour] : fixturePaths(), `${label} granted project`);
  assertWithoutPaths(Object.values(missing), fixturePaths(), `${label} refusals`);
  return status.body;
}
/**
 * D3-1b, the installation admin role on the installed package, with a fresh provider session `admin` of the one human.
 * In the fresh lane nobody ever held admin: the human's zero-role requests are refused, and the local operator grants
 * the first admin through the connected CLI at revision 0 (replayed by the CLI and the raw socket); the live grant is
 * the human's authority at once. In both lanes the admin cannot revoke itself as the last admin, a stale revision is
 * refused before that rule, an agent can neither be nor make an admin, the operator alone revokes the last admin
 * (section 4.8), and its re-grant carries a revision nobody read before: the revision of the earlier identical set is
 * stale (ABA). A redundant grant changes nothing and keeps the revision.
 */
async function rolesAdmin(admin, humanId) {
  const call = (id, input, key) => admin.call(`/api/operations/${id}`, input, key ? { "Idempotency-Key": key } : {});
  const socket = { actor: OPERATOR, method: "local_socket" };
  const adminRevision = async () => (await json(currentCli, ["account", "get", humanId])).account.adminRevision;
  const holdsAdmin = () => accountGrantRows(humanId).some(grant => grant.role === "admin" && grant.scope_kind === "installation" && grant.project_id === null);
  if (!holdsAdmin()) {
    const before = roleState();
    assert.deepEqual(await call("account.list", {}), { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") });
    assert.deepEqual(await call("role.list", { projectId: roleFixture.projectId }), { status: 404, body: operationRefusal("resource_not_found", "not_found", 404, "none") });
    assert.deepEqual(await call("admin_role.grant", { accountId: humanId, expectedRevision: "0" }, "installed-cookie-self-admin"), { status: 403, body: permissionDenied("admin_role.grant") },
      "A human without a role cannot make itself admin.");
    assert.deepEqual(roleState(), before, "The zero-role human's requests wrote nothing and reserved no key.");
    const detail = (await json(currentCli, ["account", "get", humanId])).account;
    assert.deepEqual([detail.roles, detail.adminRevision], [NO_ROLES, "0"], "Nobody ever held admin on this installation.");
    const key = "installed-first-admin", args = ["admin-role", "grant", humanId, "--expected-revision", "0", "--idempotency-key", key];
    const first = await json(currentCli, args);
    assert.match(first.revision, REVISION_HEX); assert.deepEqual(first, roleChange(null, humanId, "admin", true, true, first.revision));
    assert.deepEqual(await json(currentCli, args), first, "The connected CLI replays the first admin grant.");
    assert.deepEqual(await socketOperation("admin_role.grant", { accountId: humanId, expectedRevision: "0" }, { "Idempotency-Key": key }), { status: 200, body: first }, "The socket replays it.");
    assert.deepEqual(roleRecords([key]), [{ key, principal: OPERATOR, state: "completed" }]);
    assert.deepEqual(roleAudit(humanId), [roleEvent("admin_role.granted", socket, "human", "admin")], "One audit row, by the operator on the socket.");
    assert.equal(await adminRevision(), first.revision);
    const listed = await call("account.list", {});
    assert.equal(listed.status, 200, "The live grant is the human's authority, without a new login."); assertAccountList("api-cookie/better-auth first admin", listed.body);
    roleEvidence.firstAdmin = { lane: "fresh", zeroRoleDenied: { "account.list": "permission_denied", "role.list": "resource_not_found", "admin_role.grant (self)": "permission_denied" },
      by: "operator/local_socket (connected CLI)", from: "revision 0", replayed: ["cli", "socket"], record: "operator, completed", audit: "admin_role.granted operator/local_socket" };
  } else roleEvidence.firstAdmin = { lane: "upgraded", by: "the upgrade's grant_admin act for the sole active owner", revision: "32 hex digits" };
  const mark = roleAudit(humanId).length, r1 = await adminRevision();
  assert.match(r1, REVISION_HEX);
  const before = roleState();
  assert.deepEqual(await call("admin_role.revoke", { accountId: humanId, expectedRevision: r1 }), { status: 409, body: mutationRefusal("last_admin", "conflict", 409) }, "The last active admin cannot revoke itself.");
  assert.deepEqual(await call("admin_role.revoke", { accountId: humanId, expectedRevision: "0" }), { status: 409, body: revisionConflict }, "A stale revision is refused before the last-admin rule.");
  assert.deepEqual(await call("admin_role.grant", { accountId: roleFixture.agent.id, expectedRevision: "0" }), { status: 400, body: invalidRecipient }, "admin is never an agent's role.");
  assert.deepEqual(await bearerCall(roleFixture.agent.token)("admin_role.grant", { accountId: roleFixture.agent.id, expectedRevision: "0" }, "installed-agent-self-admin"),
    { status: 403, body: mutationRefusal("human_only", "forbidden", 403) }, "An agent cannot grant itself admin.");
  assert.deepEqual(roleState(), before, "The refused revocations and grants wrote nothing.");
  const revoked = await json(currentCli, ["admin-role", "revoke", humanId, "--expected-revision", r1]);
  assert.match(revoked.revision, REVISION_HEX); assert.deepEqual(revoked, roleChange(null, humanId, "admin", false, true, revoked.revision));
  assert.deepEqual(accountGrantRows(humanId), [], "The operator revoked the last admin.");
  assert.deepEqual(await call("account.list", {}), { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") }, "The revoked human loses account authority at once.");
  assert.deepEqual(await call("admin_role.grant", { accountId: humanId, expectedRevision: revoked.revision }), { status: 403, body: permissionDenied("admin_role.grant") }, "No self-restoration.");
  const regranted = await json(currentCli, ["admin-role", "grant", humanId, "--expected-revision", revoked.revision]);
  assert.match(regranted.revision, REVISION_HEX); assert.deepEqual(regranted, roleChange(null, humanId, "admin", true, true, regranted.revision));
  assert(![r1, revoked.revision, "0"].includes(regranted.revision), "The re-granted set has a revision nobody read before.");
  assert.deepEqual(await call("admin_role.revoke", { accountId: humanId, expectedRevision: r1 }), { status: 409, body: revisionConflict }, "The revision of the earlier identical set is stale (ABA).");
  assert.deepEqual(await call("admin_role.grant", { accountId: humanId, expectedRevision: regranted.revision }), { status: 200, body: roleChange(null, humanId, "admin", true, false, regranted.revision) },
    "A redundant grant changes nothing and keeps the revision.");
  assert.equal(await adminRevision(), regranted.revision);
  const listed = await call("account.list", {}); assert.equal(listed.status, 200); assertAccountList("api-cookie/better-auth admin after the re-grant", listed.body);
  assert.deepEqual(roleAudit(humanId).slice(mark), [roleEvent("admin_role.revoked", socket, "human", "admin"), roleEvent("admin_role.granted", socket, "human", "admin")],
    "Only the two changes are audited, each by the operator on the socket.");
  roleEvidence.lastAdmin = { selfRevoke: "last_admin", staleFirst: "role_revision_conflict", agentRecipient: "invalid_role_recipient", agentCaller: "human_only",
    operatorRevoke: "changed (operator exempt)", afterRevoke: { "account.list": "permission_denied", "admin_role.grant (self)": "permission_denied" },
    regrant: "new revision", aba: "earlier identical set's revision refused", redundant: "changed false, revision kept", audit: 2,
    concurrent: "two admins revoking each other: role-transports.test.ts (the installed fixture enrolls one human)" };
}
/**
 * D3-1b, the decisive installed case: an agent created by account.create, holding only the token the operator's
 * account.token_issue issued it, is denied, gains `operator` on one project through the real role.grant (by the human
 * admin's provider session), writes a Knowledge thread there with that same token (replayed over the API and MCP),
 * and after role.revoke (by the operator) is denied a new write and the replay of its earlier one, while that record
 * stays as it was. Under `reader` it reads exactly its project (the real worktrees in the linked lane) and never the
 * neighbour, and cannot write. Every role change is a compare-and-set: stale and ABA revisions are refused, two
 * concurrent grants on one revision give exactly one change. The agent never reaches the neighbour, writes nothing more,
 * and none of its operations-surface calls records a credential use.
 */
async function rolesAgent(admin, humanId) {
  const { projectId, neighbourId, agent, otherAgentId } = roleFixture;
  const call = (id, input, key) => admin.call(`/api/operations/${id}`, input, key ? { "Idempotency-Key": key } : {});
  const api = bearerCall(agent.token), cookie = { actor: humanId, method: "provider_session" }, socket = { actor: OPERATOR, method: "local_socket" };
  const notFound = mutationRefusal("resource_not_found", "not_found", 404), watermark = historyWatermark(), auditMark = roleAudit(agent.id).length, otherAuditMark = roleAudit(otherAgentId).length;
  const input = { projectId, title: `Installed role agent thread ${baseline}`, body: "Written with a project role granted through role.grant." }, key = `installed-role-agent-${baseline}`;
  const describe = async () => { const reply = await api("session.describe", {}); assert.equal(reply.status, 200); return reply.body; };
  const projects = async () => (await describe()).projects.map(entry => [entry.projectId, [...entry.permissions].sort()]);
  const neighbourHidden = async label => {
    for (const id of ["project.status", "project.worktrees"]) assert.deepEqual(await api(id, { projectId: neighbourId }), await api(id, { projectId: "missing-project" }), `${label}: the neighbour's ${id}`);
    const title = `Installed role agent neighbour ${baseline}`;
    assert.deepEqual(await api("knowledge.create_thread", { projectId: neighbourId, title, body: "Never written." }, `${key}-neighbour`), { status: 404, body: notFound }, `${label}: no write to the neighbour`);
    assertNoThread(`${label} neighbour`, title); assert.deepEqual(idempotencyRecords(`${key}-neighbour`), []);
  };
  /**
   * D3-1e: the agent's project resources on /mcp/operations follow its current role. Without one only the root, the test queue
   * and the server limit are listed, the root releases no item, the other two are refused, and the project's (and the neighbour's) URIs, saved or not, answer like a missing project.
   */
  const resourcesHidden = async (label, saved = []) => {
    const viewer = await operationsClient(`installed-role-agent-resources-${resourceEvidence.length}`, agent.token);
    try {
      assert.deepEqual((await viewer.listResources()).resources.map(resource => resource.uri), [RESOURCE_ROOT, QUEUE_RESOURCE, CAPACITY_RESOURCE], `${label}: only the root, the queue and the server limit are listed`);
      for (const uri of [QUEUE_RESOURCE, CAPACITY_RESOURCE]) {
        assert.deepEqual(await resourceOutcome(viewer, uri), { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") }, `${label}: ${uri} is not readable without a project`);
      }
      assert.deepEqual((await resourceOutcome(viewer, RESOURCE_ROOT)).body, { items: [], nextCursor: null }, `${label}: the root releases no project`);
      const uris = [...new Set([...saved, ...[projectId, neighbourId].flatMap(id => [resourceUri(id, "status"), resourceUri(id, "worktrees")])])];
      for (const uri of uris) assert.deepEqual(await resourceOutcome(viewer, uri), { status: 404, body: MISSING_RESOURCE }, `${label}: ${uri} answers like a missing project`);
      resourceEvidence.push({ label: `mcp/better-auth role agent ${label}`, visible: 0, uris: 3, savedUrisRefused: saved.length, refused: uris.length, answer: "resource_not_found" });
    } finally { await closeClient(viewer); }
  };
  // 1. Zero roles: the normally issued token authenticates, sees no project and writes nothing; the refusal reserves no key.
  const zero = await describe();
  assert.deepEqual([zero.actor, zero.fullAuthority, zero.projects], [{ kind: "agent", accountId: agent.id }, false, []]);
  assert.deepEqual(await api("knowledge.create_thread", input, key), { status: 404, body: notFound }, "The zero-role agent cannot write.");
  assertNoThread("api-bearer/better-auth role agent before the grant", input.title); assert.deepEqual(idempotencyRecords(key), [], "The refusal reserved no key.");
  assert.deepEqual(await api("role.grant", { projectId, accountId: agent.id, role: "operator", expectedRevision: roleFixture.offlineRevision }, `${key}-self`), { status: 404, body: notFound },
    "The agent cannot find a project to grant itself a role on.");
  await neighbourHidden("zero roles");
  await resourcesHidden("zero roles");
  // 2. The human admin grants `operator` at the revision the offline revoke left: the set is empty, its revision is not 0.
  const empty = await call("role.list", { projectId });
  assert.deepEqual(empty, { status: 200, body: { projectId, revision: roleFixture.offlineRevision, items: [], nextCursor: null } }, "role.list releases the revision the offline change left.");
  assert.deepEqual(await json(currentCli, ["role", "list", projectId]), empty.body, "The operator lists what the admin lists.");
  const grantKey = `installed-cookie-role-grant-${baseline}`, grantInput = { projectId, accountId: agent.id, role: "operator", expectedRevision: roleFixture.offlineRevision };
  const granted = await call("role.grant", grantInput, grantKey);
  assert.equal(granted.status, 200); const r1 = granted.body.revision;
  assert.match(r1, REVISION_HEX); assert.deepEqual(granted.body, roleChange(projectId, agent.id, "operator", true, true, r1));
  assert.deepEqual(await call("role.grant", grantInput, grantKey), granted, "The keyed cookie grant replays.");
  assert.deepEqual(await call("role.grant", { ...grantInput, role: "reader" }, grantKey), { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) });
  let unchanged = roleState();
  assert.deepEqual(await call("role.grant", { ...grantInput, role: "reader" }), { status: 409, body: revisionConflict }, "The revision the grant replaced is stale.");
  assert.deepEqual(await call("role.grant", { ...grantInput, role: "maintainer", expectedRevision: r1 }), { status: 400, body: invalidRecipient }, "maintainer is a human role.");
  assert.deepEqual(await call("role.grant", { ...grantInput, expectedRevision: r1 }), { status: 200, body: roleChange(projectId, agent.id, "operator", true, false, r1) }, "A redundant grant keeps the revision.");
  assert.deepEqual(roleState(), unchanged, "The refusals and the redundant grant wrote nothing.");
  const listed = await json(currentCli, ["role", "list", projectId]);
  assert.deepEqual(listed, { projectId, revision: r1, items: [{ accountId: agent.id, kind: "agent", status: "active", roles: ["operator"] }], nextCursor: null });
  assert.deepEqual((await call("role.list", { projectId })).body, listed);
  const detail = (await json(currentCli, ["account", "get", agent.id])).account;
  assert.deepEqual([detail.roles, detail.adminRevision], [{ installation: [], projects: [{ projectId, roles: ["operator"] }] }, "0"]);
  assert.deepEqual(roleRecords([grantKey]), [{ key: grantKey, principal: `account:${humanId}`, state: "completed" }]);
  // 3. The same token writes on its project, and the write replays over the API and MCP; the neighbour stays hidden.
  assert.deepEqual(await projects(), [[projectId, OPERATOR_PERMISSIONS]], "The agent sees exactly its project with the operator permissions.");
  const written = await api("knowledge.create_thread", input, key);
  assert.equal(written.status, 200, "The granted agent writes with its normally issued token.");
  assert.equal(written.body.thread.projectId, projectId);
  assertThreadAuthor("api-bearer/better-auth role-granted agent", written.body.thread, agent.id, "agent_token");
  assert.deepEqual(await api("knowledge.create_thread", input, key), written, "The keyed write replays.");
  const viaMcp = await mcpThreadCall(agent.token, input, key);
  assert.equal(viaMcp.error, undefined); assert.notEqual(viaMcp.result.isError, true);
  assert.deepEqual(viaMcp.result.structuredContent, written.body, "MCP replays the API write of the same principal and key.");
  assertThreadAuthor("api-bearer/better-auth role-granted agent replayed by the API and MCP", written.body.thread, agent.id, "agent_token");
  assert.equal(threadsBy(agent.id), 1);
  const record = idempotencyRecords(key);
  assert.deepEqual(record.map(row => row.state), ["completed"]);
  const status = await api("project.status", { projectId });
  assert.equal(status.status, 200); assert.equal(status.body.writable, true, "Its project is writable under operator.");
  unchanged = roleState();
  assert.deepEqual(await api("role.list", { projectId }), { status: 403, body: operationRefusal("human_only", "forbidden", 403, "none") }, "Its visible project still refuses an agent role read.");
  assert.deepEqual(await api("role.grant", { projectId, accountId: agent.id, role: "maintainer", expectedRevision: r1 }, `${key}-escalate`), { status: 403, body: mutationRefusal("human_only", "forbidden", 403) },
    "The agent cannot widen its own role.");
  assert.deepEqual(roleState(), unchanged, "The agent's role requests wrote nothing.");
  await neighbourHidden("operator role");
  // 4. The operator revokes the role (connected CLI, replayed by the CLI and the socket).
  const revokeKey = `installed-cli-role-revoke-${baseline}`, revokeArgs = ["role", "revoke", projectId, agent.id, "operator", "--expected-revision", r1, "--idempotency-key", revokeKey];
  const revoked = await json(currentCli, revokeArgs), r2 = revoked.revision;
  assert.match(r2, REVISION_HEX); assert.deepEqual(revoked, roleChange(projectId, agent.id, "operator", false, true, r2));
  assert.deepEqual(await json(currentCli, revokeArgs), revoked, "The connected CLI replays the revoke.");
  assert.deepEqual(await socketOperation("role.revoke", { projectId, accountId: agent.id, role: "operator", expectedRevision: r1 }, { "Idempotency-Key": revokeKey }), { status: 200, body: revoked });
  assert.deepEqual(roleRecords([revokeKey]), [{ key: revokeKey, principal: OPERATOR, state: "completed" }]);
  // 5. Denied again: a new key, and the replay of the earlier write on every transport; the retained record stays as it was.
  assert.deepEqual(await projects(), []);
  assert.deepEqual(await api("knowledge.create_thread", { ...input, title: `${input.title} after the revoke` }, `${key}-after`), { status: 404, body: notFound }, "A new write is denied.");
  assertNoThread("api-bearer/better-auth role agent after the revoke", `${input.title} after the revoke`); assert.deepEqual(idempotencyRecords(`${key}-after`), []);
  assert.deepEqual(await api("knowledge.create_thread", input, key), { status: 404, body: notFound }, "The replay of the earlier write is denied.");
  assert.deepEqual(await mcpThreadCall(agent.token, input, key), { jsonrpc: "2.0", id: 41, error: { code: -32000, message: "resource_not_found", data: notFound.error } }, "The MCP replay is denied.");
  assert.deepEqual(idempotencyRecords(key), record, "The denials left the retained record as it was."); assert.equal(threadsBy(agent.id), 1);
  // 6. `reader`: exactly its project, the real worktrees in the linked lane, the neighbour hidden, no write; then revoked.
  const readerGrant = await call("role.grant", { projectId, accountId: agent.id, role: "reader", expectedRevision: r2 }), r3 = readerGrant.body.revision;
  let readerUris = [];
  assert.equal(readerGrant.status, 200); assert.deepEqual(readerGrant.body, roleChange(projectId, agent.id, "reader", true, true, r3));
  assert.deepEqual(await projects(), [[projectId, READER_PERMISSIONS]], "The agent sees exactly its project with the reader permissions.");
  const readerStatus = await scopedRepositoryReads("api-bearer/better-auth reader", api, projectId, neighbourId);
  assert.equal(readerStatus.writable, false, "Its project is not writable under reader.");
  // D3-3c: an actual agent holding only `reader` on one project waits on it over the API; the neighbour waits like a missing project.
  const readerCursor = await projectWaits("api-bearer/better-auth reader", api, projectId, { visible: true, hidden: [neighbourId], invalid: true });
  const tools = new operationsSdk.Client({ name: "installed-role-agent", version: "1" }); clients.push(tools);
  try {
    await tools.connect(new operationsSdk.StreamableHTTPClientTransport(new URL(mcpURL), { requestInit: { headers: { Authorization: `Bearer ${agent.token}` } } }));
    assert.deepEqual((await tools.listTools()).tools.map(tool => tool.name), OPERATION_TOOLS, "A role-holding agent still lists no account, role or approval tool.");
    await scopedRepositoryReads("mcp/better-auth reader", toolRead(tools), projectId, neighbourId);
    // D3-3c: the same agent's project_wait on its SDK session, the neighbour refused like a missing project as a JSON-RPC error.
    await projectWaits("mcp/better-auth reader", toolWait(tools), projectId, { visible: true, hidden: [neighbourId] });
    // D3-1e: the reader's resource views: the same scoped reads, then exactly its project's two URIs with the tools' text.
    await scopedRepositoryReads("mcp-resource/better-auth reader", resourceRead(tools), projectId, neighbourId);
    const readable = await projectResources("mcp/better-auth reader", tools);
    assert.deepEqual(readable.visible, [projectId], "The reader's resources name exactly its project.");
    readerUris = readable.uris.filter(uri => ![RESOURCE_ROOT, QUEUE_RESOURCE, CAPACITY_RESOURCE].includes(uri));
  } finally { await tools.close(); clients.splice(clients.indexOf(tools), 1); }
  assert.deepEqual(await api("knowledge.create_thread", { ...input, title: `${input.title} as reader` }, `${key}-reader`), { status: 403, body: mutationRefusal("permission_denied", "forbidden", 403) },
    "reader holds no knowledge:write.");
  assertNoThread("api-bearer/better-auth reader", `${input.title} as reader`); assert.deepEqual(idempotencyRecords(`${key}-reader`), []);
  await neighbourHidden("reader role");
  const readerRevoke = await call("role.revoke", { projectId, accountId: agent.id, role: "reader", expectedRevision: r3 }), r4 = readerRevoke.body.revision;
  assert.equal(readerRevoke.status, 200); assert.deepEqual(readerRevoke.body, roleChange(projectId, agent.id, "reader", false, true, r4));
  // D3-3c: every wait rechecks the current role. The cursor the reader was issued now answers like a missing project,
  // without a cursor or status, on the API and on the wire of /mcp/operations, where the neighbour answers the same.
  assert.deepEqual(await api("project.wait", { projectId, cursor: readerCursor, timeoutMs: WAIT_SHORT_MS }), { status: 404, body: WAIT_MISSING },
    "The revoked reader's cursor waits like a missing project.");
  for (const [id, target] of [[25, projectId], [26, neighbourId], [27, "missing-project"]]) {
    assert.deepEqual(await rawProjectWait(agent.token, { projectId: target, cursor: target === projectId ? readerCursor : WAIT_SEED, timeoutMs: WAIT_SHORT_MS }, id),
      rawWaitRefusal(id, WAIT_MISSING), "After the revoke, the agent's raw project_wait is refused like a missing project.");
  }
  projectWaitEvidence.recheck.push({ label: "better-auth reader after role.revoke", surfaces: ["api-bearer", "mcp (raw JSON-RPC)"], issuedCursor: "resource_not_found",
    neighbourAndMissing: "alike", refusal: "JSON-RPC -32000, data = public error" });
  // The URIs the reader saved stop working at once: each read rechecks the current role.
  assert.deepEqual(readerUris, [resourceUri(projectId, "status"), resourceUri(projectId, "worktrees")]);
  await resourcesHidden("reader revoked", readerUris);
  // ABA: the set is empty again, as at every earlier empty revision, but each of them is stale.
  unchanged = roleState();
  for (const stale of ["0", roleFixture.offlineRevision, r2]) {
    assert.deepEqual(await refusal(currentCli, ["role", "grant", projectId, agent.id, "operator", "--expected-revision", stale]), revisionConflict, "An earlier empty set's revision is stale (ABA).");
  }
  assert.deepEqual(roleState(), unchanged);
  assert.equal(new Set(["0", roleFixture.offlineRevision, r1, r2, r3, r4]).size, 6, "Every change gave the set a new revision.");
  // 7. Positive control: with the role back, the same key replays the original answer, never a second thread; revoked again.
  const regrant = await json(currentCli, ["role", "grant", projectId, agent.id, "operator", "--expected-revision", r4]), r5 = regrant.revision;
  assert.deepEqual(regrant, roleChange(projectId, agent.id, "operator", true, true, r5));
  assert.deepEqual(await api("knowledge.create_thread", input, key), written, "The retained record answers its owner again.");
  assert.equal(threadsBy(agent.id), 1); assert.deepEqual(idempotencyRecords(key), record);
  const rerevoke = await json(currentCli, ["role", "revoke", projectId, agent.id, "operator", "--expected-revision", r5]), r6 = rerevoke.revision;
  assert.deepEqual(rerevoke, roleChange(projectId, agent.id, "operator", false, true, r6));
  assert.deepEqual(await api("knowledge.create_thread", input, key), { status: 404, body: notFound });
  // 8. Two concurrent grants decided on one revision: exactly one changes the set, the other is a revision conflict.
  // The race runs as the operator on the private socket, so the cookie transport's provider-session admission, which
  // may answer busy / admission_refused while another request holds the connection (authorization contract), is no
  // party to it. The human authority's stale refusal is proved on its own once the race has settled.
  const contenders = [agent.id, otherAgentId], beforeRace = roleState();
  const outcome = reply => `${reply.status}/${typeof reply.body?.error?.reason === "string" && /^[a-z_]{1,64}$/.test(reply.body.error.reason) ? reply.body.error.reason : "unrecognised"}`;
  const race = await Promise.all(contenders.map(accountId => socketOperation("role.grant", { projectId, accountId, role: "reader", expectedRevision: r6 })));
  const winners = race.flatMap((reply, index) => reply.status === 200 ? [index] : []);
  assert.equal(winners.length, 1, `Exactly one of two concurrent grants on one revision changes the set (${race.map(outcome).join(", ")}).`);
  const winner = contenders[winners[0]], loserId = contenders[1 - winners[0]], loser = race[1 - winners[0]], won = race[winners[0]].body;
  assert.deepEqual(loser, { status: 409, body: revisionConflict }, `The other is refused before its write (${outcome(loser)}).`);
  assert.deepEqual(won, roleChange(projectId, winner, "reader", true, true, won.revision));
  assert.match(won.revision, REVISION_HEX); assert.notEqual(won.revision, r6);
  assert.deepEqual(accountGrantRows(winner), [{ role: "reader", scope_kind: "project", project_id: projectId }], "The winning grant wrote its one role.");
  assert.deepEqual(accountGrantRows(loserId), [], "The refused grant wrote nothing.");
  const afterRace = roleState();
  assert.deepEqual([afterRace.audit, afterRace.records], [beforeRace.audit + 1, beforeRace.records], "Only the winning grant was audited; neither unkeyed grant retained a record.");
  // The human admin's provider session, deciding on the same superseded revision, is refused with no effect.
  assert.deepEqual(await call("role.grant", { projectId, accountId: loserId, role: "reader", expectedRevision: r6 }), { status: 409, body: revisionConflict },
    "The admin's cookie grant on the revision the race superseded is a revision conflict.");
  assert.deepEqual(roleState(), afterRace, "The stale cookie grant wrote, audited and retained nothing.");
  assert.deepEqual(accountGrantRows(loserId), []);
  assert.deepEqual(await json(currentCli, ["role", "revoke", projectId, winner, "reader", "--expected-revision", won.revision]).then(value => [value.granted, value.changed]), [false, true]);
  // 9. Nothing else: no role left, one thread and one created history entry, the neighbour untouched, no credential use recorded.
  for (const id of contenders) assert.deepEqual(accountGrantRows(id), []);
  assert.deepEqual((await json(currentCli, ["role", "list", projectId])).items, []);
  const after = historyWatermark();
  assert.equal(after.rows, watermark.rows + 1, "The one write added exactly one history entry.");
  assert.equal(observe(db => db.prepare("SELECT count(*) n FROM knowledge_threads WHERE project_id=? AND created_by=?").get(neighbourId, agent.id).n), 0);
  assert.deepEqual(credentialUsage(agent.id), roleFixture.usage, "No operations-surface call recorded a credential use.");
  const changes = roleAudit(agent.id).slice(auditMark);
  const expected = [roleEvent("role.granted", cookie, "agent", "operator", projectId), roleEvent("role.revoked", socket, "agent", "operator", projectId),
    roleEvent("role.granted", cookie, "agent", "reader", projectId), roleEvent("role.revoked", cookie, "agent", "reader", projectId),
    roleEvent("role.granted", socket, "agent", "operator", projectId), roleEvent("role.revoked", socket, "agent", "operator", projectId)];
  const raced = [roleEvent("role.granted", socket, "agent", "reader", projectId), roleEvent("role.revoked", socket, "agent", "reader", projectId)];
  if (winner === agent.id) expected.push(...raced);
  assert.deepEqual(changes, expected, "One audit row per change, each naming its author and method; no refusal or redundant write is audited.");
  assert.deepEqual(roleAudit(otherAgentId).slice(otherAuditMark), winner === otherAgentId ? raced : [],
    "The other contender's audit holds the operator's race grant and revoke only when it won; its refusals are not audited.");
  // The token lifecycle (D3-1c) replays this write with a replaced and with a new token of the same account.
  roleFixture.write = { input, key, written, record };
  roleEvidence.agent = { created: "account.create (operator/local_lock)", token: "account.token_issue by the operator (local_lock) in better-auth mode, while stopped",
    beforeGrant: { write: "resource_not_found", keyReserved: false, selfGrant: "resource_not_found" },
    grant: { by: "human admin/provider_session", role: "operator", from: "offline revision (empty set, not 0)", replayed: true, keyConflict: "idempotency_conflict",
      stale: "role_revision_conflict", recipient: "invalid_role_recipient", redundant: "changed false" },
    write: { operation: "knowledge.create_thread", status: 200, author: "agent/agent_token", replays: ["api", "mcp"], threads: 1 },
    agentRoleRequests: "human_only", revoke: { by: "operator/local_socket", replayed: ["cli", "socket"] },
    afterRevoke: { newKey: "resource_not_found", replay: ["api: resource_not_found", "mcp: resource_not_found"], recordUnchanged: true, threads: 1 },
    reader: { permissions: READER_PERMISSIONS.length, write: "permission_denied", writable: false }, aba: 3, distinctRevisions: 6,
    positiveControl: "re-granted operator: the retained record answers the original thread; revoked again",
    neighbour: { reads: "like a missing project", writes: 0 }, historyEntries: 1, credentialUseRecorded: false, holder: "no claim exists in the fixture: holder identity gating stays covered by project-reads-transports.test.ts" };
  roleEvidence.concurrent = { grants: 2, revision: "one", changed: 1, refused: "role_revision_conflict", winner: winner === agent.id ? "role agent" : "other agent", cleanedUp: true,
    surfaces: { race: "unix (operator/local_socket, unkeyed, concurrent)", staleHumanGrant: "api-cookie (human admin/provider_session)", revoke: "cli-socket (operator/local_socket)" },
    staleHumanGrant: { revision: "the one the race superseded", target: "the losing contender", refused: "role_revision_conflict", written: false },
    audited: { winner: "granted and revoked by operator/local_socket", loser: "nothing", refusals: "none" } };
}
/** One request to the worker listener (TLS) with an optional bearer secret and headers. */
const workerRequest = (path, { method = "POST", secret, body = {}, headers = {} }) => new Promise((accept, reject) => {
  const request = httpsRequest({ hostname: "127.0.0.1", port: workerPort, ca: workerCa, path, method,
    headers: { "Content-Type": "application/json", ...(secret ? { Authorization: `Bearer ${secret}` } : {}), ...headers } }, response => {
    const chunks = []; response.on("data", chunk => chunks.push(chunk)); response.on("error", reject);
    response.on("end", () => { try { accept({ status: response.statusCode, body: JSON.parse(Buffer.concat(chunks)) }); } catch (error) { reject(error); } });
  });
  request.setTimeout(10_000, () => request.destroy(new Error("Worker operations deadline"))); request.on("error", reject); request.end(method === "GET" ? undefined : JSON.stringify(body));
});
const workerOperation = (secret, operation, body, headers) => workerRequest(`/api/operations/${operation}`, { secret, body, headers });
/** An installed operations SDK client connected with `secret`; close it with {@link closeClient}. */
async function operationsClient(name, secret) {
  const client = new operationsSdk.Client({ name, version: "1" }); clients.push(client);
  const transport = new operationsSdk.StreamableHTTPClientTransport(new URL(mcpURL), { requestInit: { headers: secret ? { Authorization: `Bearer ${secret}` } : {} } });
  operationsTransports.set(client, transport);
  await client.connect(transport);
  return client;
}
/**
 * D1c-2: the transport of each {@link operationsClient}, so {@link closeClient} ends its coordination session with
 * DELETE instead of leaving it counted until its idle expiry. A credential that no longer authenticates cannot close
 * it (the refusal is ignored); its row is then the budget's to invalidate.
 */
const operationsTransports = new WeakMap();
const closeClient = async client => {
  await operationsTransports.get(client)?.terminateSession().catch(() => {});
  await client.close().catch(() => {}); const index = clients.indexOf(client); if (index >= 0) clients.splice(index, 1);
};
/** One test-run operation on an {@link operationsClient}'s session: a refused read is an isError result, every other refusal JSON-RPC -32000. */
const testRunCall = client => async (operation, input, key) => {
  const outcome = await client.callTool({ name: MCP_TOOL(operation), arguments: { ...input, ...(key ? { idempotencyKey: key } : {}) } }).then(result => ({ result }), error => ({ error }));
  if (outcome.result) {
    const body = outcome.result.structuredContent;
    return { status: outcome.result.isError ? body.error.status : 200, body };
  }
  assert(outcome.error instanceof operationsSdk.McpError && outcome.error.code === -32000, `${operation}: a refusal is a JSON-RPC -32000 error`);
  return { status: outcome.error.data.status, body: { error: outcome.error.data } };
};
/** The released body of a successful call; a refusal names only its reason. */
const testRunValue = (reply, label) => { assert.equal(reply.status, 200, `${label} (${reply.body?.error?.reason ?? "no reason"})`); return reply.body; };
/** The run's full status once `read` shows it finished with its cleanup confirmed and stored. */
const finishedRun = (read, runId, label) => wait(async () => {
  const body = testRunValue(await read("test_run.read", { runId }), label);
  return body.releaseSafe ? body : null;
}, 30_000);
/** One `test-run` CLI command of the operator, with its JSON input on stdin. */
const cliTestRun = (operation, input, key) => json(currentCli, ["test-run", operation, "--input-stdin", ...(key ? ["--idempotency-key", key] : [])], {}, input);
/**
 * D3-7 for the installation in token or open mode: one real run of `node:test`. A request without a coordination session
 * cannot enqueue; an MCP session can, and its key returns the first receipt. The API caller of the same credential reads
 * the finished run and finds it by that key but, without the originating session, cannot cancel it. The operator reads
 * the same status through the CLI, whose removed inspect and stop verbs are refused.
 */
async function installationTestRun(mode, secret, { registrationId, worktreePath, phase, evidence }) {
  const label = `test runs/${mode}`, api = bearerRead(secret);
  const target = { registrationId, worktreePath, presetId: "node:test" }, key = `installed-test-run-${mode}`;
  assert.deepEqual(await api("test_run.enqueue", target), { status: 401, body: mutationRefusal("coordination_session_required", "unauthenticated", 401, "reauthenticate") },
    `${label}: an enqueue needs a coordination session`);
  const client = await operationsClient(`installed-test-run-${mode}`, secret), call = testRunCall(client);
  try {
    const queued = testRunValue(await call("test_run.enqueue", target, key), `${label}: enqueue`), { runId } = queued;
    assert.deepEqual([queued.view, queued.registrationId, queued.worktreePath, queued.presetId, queued.releaseSafe], ["full", registrationId, worktreePath, "node:test", false], `${label}: the receipt`);
    assert.deepEqual(testRunValue(await call("test_run.enqueue", target, key), `${label}: replay`), queued, `${label}: the key returns its first receipt`);
    const finished = await finishedRun(api, runId, `${label}: read`);
    assert.equal(finished.phase, phase, `${label}: the outcome`);
    const lines = testRunValue(await api("test_run.logs", { runId }), `${label}: logs`).lines;
    if (evidence) {
      assert(lines.some(line => line.includes(evidence)), `${label}: the logs hold the fixture's output`);
      assert(!JSON.stringify(finished).includes(evidence), `${label}: the status carries no output`);
    }
    const found = testRunValue(await api("test_run.lookup_intent", { ...target, originalKey: key }), `${label}: lookup`);
    assert.deepEqual([found.outcome, found.status?.runId], ["found", runId], `${label}: the key finds its run`);
    assert.deepEqual(await api("test_run.cancel", { runId }), { status: 401, body: mutationRefusal("coordination_session_required", "unauthenticated", 401, "reauthenticate") },
      `${label}: a cancel needs a coordination session`);
    assert.deepEqual(await call("test_run.cancel", { runId }), { status: 409, body: mutationRefusal("run_terminal", "conflict", 409) }, `${label}: a finished run is not cancelled`);
    assert.deepEqual(await cliTestRun("test_run.read", { runId }), finished, `${label}: the CLI prints the same status`);
    for (const verb of ["inspect", "stop"]) {
      const removed = await command(currentCli, ["test-run", verb, runId]);
      assert.deepEqual([removed.code, removed.stdout], [1, ""], `${label}: test-run ${verb} is removed`);
      assert.equal(JSON.parse(removed.stderr.trim().split("\n").at(-1)).error.reason, "invalid_test_run_input", `${label}: test-run ${verb} is no alias`);
    }
    testRunEvidence.installation.push({ mode, phase, unboundEnqueue: "coordination_session_required", replayed: true, lookup: "found", removedVerbs: ["inspect", "stop"] });
  } finally { await closeClient(client); }
}
/** One `system` CLI command of the operator, with its JSON input on stdin. */
const cliSystem = (operation, input, key) => json(currentCli, ["system", operation, "--input-stdin", ...(key ? ["--idempotency-key", key] : [])], {}, input);
/** The stored measurement of one worktree once its scan has finished. */
const measuredStorage = (read, target, label) => wait(async () => {
  const body = testRunValue(await read("storage.read", { registrationId: target.registrationId, worktreePaths: [target.worktreePath] }), label);
  return body.snapshots[0].status === "available" ? body : null;
}, 30_000);
/**
 * D3-8a for the installation in token or open mode: the API, MCP and the CLI answer alike, a write takes the first
 * receipt of its key, and the installation-wide reads are open to it.
 */
async function installationSystem(mode, secret, { registrationId, worktreePath }) {
  const label = `system/${mode}`, api = bearerRead(secret), target = { registrationId, worktreePath };
  const client = await operationsClient(`installed-system-${mode}`, secret), call = testRunCall(client);
  try {
    const capacity = testRunValue(await api("capacity.read", {}), `${label}: capacity`), { enabled, limit, used, available } = capacity;
    assert.deepEqual(testRunValue(await call("capacity.read", {}), `${label}: capacity over MCP`), capacity, `${label}: MCP reads the same limit`);
    assert.deepEqual(await cliSystem("capacity.read", {}), capacity, `${label}: the CLI prints the same limit`);
    assert.deepEqual(testRunValue(await call("capacity.set", { enabled, limit }), `${label}: capacity.set`), { enabled, limit, used, available }, `${label}: the same limit changes nothing`);
    assert.equal(testRunValue(await api("capacity.detail_read", {}), `${label}: capacity.detail_read`).holdersTruncated, false);

    const key = `installed-storage-refresh-${mode}`, refreshed = testRunValue(await call("storage.refresh", target, key), `${label}: storage.refresh`);
    assert.deepEqual([refreshed.registrationId, refreshed.worktreePath], [registrationId, worktreePath], `${label}: the refresh names its worktree`);
    assert.deepEqual(testRunValue(await call("storage.refresh", target, key), `${label}: replay`), refreshed, `${label}: the key returns its first receipt`);
    const measured = await measuredStorage(api, target, `${label}: storage.read`);
    assert.deepEqual([measured.registrationId, measured.snapshots.length, measured.detail?.worktreePath], [registrationId, 1, worktreePath], `${label}: one worktree with its history`);
    // The fixture repository is no Next.js project, so nothing in it counts as a build cache.
    assert.deepEqual(await refusal(currentCli, ["system", "storage.cache_delete", "--input-stdin", "--idempotency-key", `installed-cache-delete-${mode}`], {}, { ...target, cache: "next" }),
      mutationRefusal("not_a_nextjs_project", "conflict", 409), `${label}: no cache is deleted outside a Next.js project`);
    // As a Next.js project for a moment: its build cache goes, and the key repeats the first receipt.
    const manifest = join(worktreePath, "package.json"), written = await readFile(manifest, "utf8"), cache = join(worktreePath, ".next");
    try {
      await writeFile(manifest, JSON.stringify({ ...JSON.parse(written), dependencies: { next: "0.0.0" } }));
      await mkdir(join(cache, "cache"), { recursive: true }); await writeFile(join(cache, "cache", "entry"), "cached\n");
      const remove = () => cliSystem("storage.cache_delete", { ...target, cache: "next" }, `installed-cache-deleted-${mode}`), removed = { ...target, cache: "next", removed: true };
      assert.deepEqual(await remove(), removed, `${label}: the build cache is deleted`);
      assert(!existsSync(cache), `${label}: nothing is left of the build cache`);
      await mkdir(cache);
      assert.deepEqual(await remove(), removed, `${label}: the key returns its first receipt`);
      assert(existsSync(cache), `${label}: a repeated key deletes nothing`);
    } finally { await rm(cache, { recursive: true, force: true }); await writeFile(manifest, written); }

    for (const [surface, read] of [["API", api], ["MCP", call]]) {
      const logs = testRunValue(await read("runtime_logs.read", { registrationId }), `${label}: runtime logs over ${surface}`);
      assert.deepEqual([logs.registrationId, Array.isArray(logs.lines)], [registrationId, true], `${label}: the runtime logs over ${surface}`);
      const web = testRunValue(await read("godot_web.status", { registrationId }), `${label}: Godot Web over ${surface}`);
      assert.deepEqual([web.registrationId, web.configured, web.export], [registrationId, false, null], `${label}: no Godot Web preview over ${surface}`);
    }

    const diagnostics = await cliSystem("diagnostics.mcp", {});
    assert.deepEqual([diagnostics.status, diagnostics.server.phase], ["enabled", "running"], `${label}: the MCP listener`);
    const directory = testRunValue(await call("directory.browse", {}), `${label}: directory.browse`);
    assert.deepEqual([directory.current, directory.parent, directory.files], [directory.root, null, []], `${label}: browsing starts at the root, without files`);
    systemEvidence.installation.push({ mode, surfaces: ["api", "mcp", "cli"], refreshReplayed: true, cacheDeletion: "deleted once, refused outside a Next.js project", diagnostics: "running" });
  } finally { await closeClient(client); }
}
/** One open `events.subscribe` stream: its frames as they arrive, and whether the server ended it. */
async function eventStream(label, headers) {
  const stream = { frames: [], ended: false };
  const response = await new Promise((accept, reject) => {
    const request = httpRequest(`${endpoint}/api/operations/${EVENTS_SUBSCRIBE}`, { method: "POST", agent: false, headers: { "Content-Type": "application/json", ...headers } }, accept);
    // Longer than the 20 s between two heartbeats.
    request.setTimeout(30_000, () => request.destroy(new Error("Event stream deadline"))); request.on("error", reject); request.end("{}");
    stream.close = () => request.destroy();
  });
  let text = "";
  response.setEncoding("utf8"); response.on("error", () => {}); response.once("close", () => { stream.ended = true; });
  response.on("data", chunk => {
    const parts = (text + chunk).split("\n\n"); text = parts.pop();
    for (const part of parts) { const frame = /^event: (.+)\ndata: (.+)$/.exec(part); stream.frames.push(frame ? { type: frame[1], ...JSON.parse(frame[2]) } : { type: "malformed" }); }
  });
  assert.deepEqual([response.statusCode, response.headers["content-type"]], [200, "text/event-stream; charset=utf-8"], `${label}: the stream opens`);
  await wait(() => stream.frames.length > 0);
  assert.deepEqual([stream.frames[0].type, Object.keys(stream.frames[0])], ["ready", ["type", "epoch"]], `${label}: the first frame is ready`);
  return stream;
}
const changedFrames = stream => stream.frames.filter(frame => frame.type !== "ready" && frame.type !== "heartbeat");
const announces = (stream, registrationId) => changedFrames(stream).some(frame => frame.registrationIds?.includes(registrationId));
/** D3-8b for the installation in token or open mode: `ready`, then the change of a registration. The private socket offers no stream. */
async function installationEvents(mode, secret, target) {
  const label = `events/${mode}`, stream = await eventStream(label, secret ? { Authorization: `Bearer ${secret}` } : {});
  try {
    await cliSystem("storage.refresh", target, `installed-event-refresh-${mode}`);
    await wait(() => announces(stream, target.registrationId));
  } finally { stream.close(); }
  assert.deepEqual(await socketOperation(EVENTS_SUBSCRIBE, {}), { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") }, `unix/${mode} ${EVENTS_SUBSCRIBE}`);
  eventEvidence.notServed.push({ listener: "unix", mode }); eventEvidence.installation.push({ mode, frames: ["ready", "changed"] });
}
/**
 * D3-8b in better-auth: a human without the admin role (cookie) and a new agent (token) read `visible` alone, the human
 * admin (cookie) reads everything. A change of `hidden` reaches the admin and neither reader, a change of `visible`
 * reaches all three. Then the agent's token is revoked: its stream ends without another frame, the others stay open.
 */
async function accountEvents({ admin, reader }, { visible, hidden }) {
  const label = "events/better-auth", session = jar => ({ Host: "controller.test", Origin: origin, Cookie: [...jar.cookies].map(([key, value]) => `${key}=${value}`).join("; ") });
  const change = (operation, accountId, expectedRevision) => json(currentCli, roleArgs(operation, { projectId: visible.projectId, accountId, role: "reader", expectedRevision }));
  const revision = async () => (await json(currentCli, ["role", "list", visible.projectId])).revision;
  const refresh = ({ registrationId, worktreePath }, key) => cliSystem("storage.refresh", { registrationId, worktreePath }, key);
  const { accountId } = (await json(currentCli, ["account", "create", "agent"])).account;
  const issued = delivered(await json(currentCli, ["account", "token-issue", accountId]), accountId);
  for (const id of [accountId, reader.accountId]) await change("role.grant", id, await revision());
  const streams = {};
  try {
    streams.admin = await eventStream(`${label}: admin`, session(admin));
    streams.reader = await eventStream(`${label}: reader`, session(reader.jar));
    streams.agent = await eventStream(`${label}: agent`, { Authorization: `Bearer ${issued.token}` });
    await refresh(hidden, "installed-event-refresh-hidden"); await wait(() => announces(streams.admin, hidden.registrationId));
    await refresh(visible, "installed-event-refresh-visible");
    for (const [name, stream] of Object.entries(streams)) {
      await wait(() => announces(stream, visible.registrationId));
      if (name === "admin") continue;
      for (const frame of changedFrames(stream)) assert.deepEqual([frame.registrationIds, frame.all], [[visible.registrationId], false], `${label}: the ${name} learns nothing about the other project`);
    }

    await json(currentCli, ["account", "token-revoke", accountId, issued.id]);
    const received = changedFrames(streams.agent).length, others = [streams.admin, streams.reader].map(stream => changedFrames(stream).length);
    await refresh(visible, "installed-event-refresh-revoked");
    await wait(() => streams.agent.ended);
    await wait(() => [streams.admin, streams.reader].every((stream, index) => changedFrames(stream).length > others[index]));
    assert.equal(changedFrames(streams.agent).length, received, `${label}: nothing is written after the revocation`);
    assert.deepEqual([streams.admin.ended, streams.reader.ended], [false, false], `${label}: the other streams stay open`);
    assert.deepEqual(await bearerCall(issued.token)(EVENTS_SUBSCRIBE, {}), { status: 401, body: operationRefusal("invalid_credential") }, `${label}: the revoked token opens no stream`);
  } finally { for (const stream of Object.values(streams)) stream.close(); }
  await change("role.revoke", reader.accountId, await revision());
  await json(currentCli, ["account", "disable", accountId]);
  eventEvidence.accounts = { callers: ["human admin (cookie)", "reader human (cookie)", "reader agent (token)"], hiddenProject: "announced to the admin alone",
    revokedToken: "the stream ended without another frame" };
}
/** Puts the key files of the next controller start into the fixture's environment. */
function vaultKeyFiles(current, recovery) {
  for (const [name, path] of [["WORKTREE_CONTROL_DEV_VAULT_KEY_FILE", current], ["WORKTREE_CONTROL_DEV_VAULT_RECOVERY_KEY_FILE", recovery]]) {
    if (path) env[name] = path; else delete env[name];
  }
}
/**
 * D3-9 in better-auth, over two controller starts. A human with the secrets role (cookie) imports a dotenv text and reads
 * it, an agent with that role reads it over MCP, and the human admin, who does not hold the role, reads the audit alone.
 * The next start has a new key and the old one for recovery: nothing opens until the operator recovers the key.
 */
async function vaultRoles({ admin, reader }, { projectId, registrationId }) {
  const label = "vault/better-auth", variable = "FAKE_INSTALLED_VARIABLE", value = `FAKE_DEV_ONLY_${randomUUID()}`, target = { registrationId };
  // Scanned like a password: in CLI output, in the controller's output and in the report.
  passwordNeedles.add(value);
  const [first, next] = ["first", "next"].map(name => join(root, `vault-${name}.key`));
  for (const path of [first, next]) await writeFile(path, randomBytes(32), { mode: 0o600 });
  const call = jar => (operation, input, key) => jar.call(`/api/operations/${operation}`, input, key ? { "Idempotency-Key": key } : {});
  const human = call(reader.jar), administrator = call(admin);
  const hidden = { status: 404, body: operationRefusal("resource_not_found", "not_found", 404, "none") }, denied = { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") };
  const change = async (operation, accountId) => {
    const { revision } = await json(currentCli, ["role", "list", projectId]);
    await json(currentCli, roleArgs(operation, { projectId, accountId, role: "secrets", expectedRevision: revision }));
  };
  const agentRead = async (token, input) => {
    const client = await operationsClient("installed-vault-agent", token);
    try { return await testRunCall(client)("vault.read", input); } finally { await closeClient(client); }
  };
  const { accountId } = (await json(currentCli, ["account", "create", "agent"])).account;
  const { token } = delivered(await json(currentCli, ["account", "token-issue", accountId]), accountId);
  let entry;
  try {
    vaultKeyFiles(first); await start();
    try {
      assert.deepEqual(await human("vault.list", target), hidden, `${label}: no role, no Vault`);
      for (const id of [reader.accountId, accountId]) await change("role.grant", id);
      const input = { ...target, name: "installed", dotenv: `${variable}="${value}"\n` }, key = "installed-vault-import";
      assert.deepEqual(await administrator("vault.import", input), { status: 403, body: mutationRefusal("permission_denied", "forbidden", 403) }, `${label}: an admin without the secrets role imports nothing`);
      const imported = testRunValue(await human("vault.import", input, key), `${label}: import`);
      entry = { ...target, entryId: imported.entryId };
      assert.deepEqual(imported, { ...entry, name: "installed", revision: 1 }, `${label}: the receipt names no variable`);
      assert.deepEqual(testRunValue(await human("vault.import", input, key), `${label}: replay`), imported, `${label}: the key returns its first receipt`);
      const listed = testRunValue(await human("vault.list", target), `${label}: list`).entries;
      assert.deepEqual([listed.length, listed[0].entryId, listed[0].variableNames, JSON.stringify(listed).includes(value)], [1, entry.entryId, [variable], false], `${label}: the list names the variable, not its value`);
      assert(testRunValue(await human("vault.read", entry), `${label}: the human reads`).values[variable] === value, `${label}: the human reads the imported value`);
      assert(testRunValue(await agentRead(token, entry), `${label}: the agent reads over MCP`).values[variable] === value, `${label}: the agent reads the imported value`);
      for (const [operation, body] of [["vault.list", target], ["vault.read", entry]]) assert.deepEqual(await administrator(operation, body), denied, `${label}: ${operation} is not an admin's`);
      assert.deepEqual(testRunValue(await administrator("vault.audit", target), `${label}: audit`).events.map(event => [event.operation, event.actor, event.entryId]),
        [["vault.import", { kind: "account", accountId: reader.accountId }, entry.entryId]], `${label}: the admin sees who wrote, and one import`);
      assert.deepEqual(await human("vault.audit", target), denied, `${label}: the audit is not a secrets holder's`);
    } finally { await stop(); }

    vaultKeyFiles(next, first); await start();
    try {
      assert.deepEqual(await human("vault.read", entry), { status: 503, body: operationRefusal("vault_unreadable", "unavailable", 503, "none") }, `${label}: the new key alone opens nothing`);
      const recover = () => json(currentCli, ["vault", "vault.recover_key", "--input-stdin", "--idempotency-key", "installed-vault-recover"], {}, {});
      const recovered = { recovered: 1, current: 0, unreadable: 0 };
      assert.deepEqual(await recover(), recovered, `${label}: the operator moves the one Vault to the new key`);
      assert.deepEqual(await recover(), recovered, `${label}: the key returns its first counts`);
      assert(testRunValue(await human("vault.read", entry), `${label}: read after the recovery`).values[variable] === value, `${label}: the recovered Vault keeps the value`);
      await change("role.revoke", reader.accountId);
      assert.deepEqual(await human("vault.read", entry), hidden, `${label}: the revoked role closes the Vault`);
      await json(currentCli, ["account", "disable", accountId]);
    } finally { await stop(); }
  } finally { vaultKeyFiles(); }
  for (const name of ["state.sqlite3", "state.sqlite3-wal"]) {
    const path = join(directoryArgs[1], name), bytes = existsSync(path) ? await readFile(path) : Buffer.alloc(0);
    for (const needle of [value, variable]) assert(!bytes.includes(needle), `${label}: ${name} holds neither the value nor its name`);
  }
  vaultEvidence.roles = { callers: ["human without a role (cookie)", "human with secrets (cookie)", "agent with secrets (MCP)", "human admin (cookie)", "operator (CLI)"],
    adminWithoutSecrets: "the audit alone", keyChange: "unreadable until vault.recover_key, then every value kept", replayed: ["vault.import", "vault.recover_key"], plaintextInDatabase: false };
}
/**
 * D3-10 in better-auth, on a controller that offers one export target. A human with the maintainer role (cookie) creates
 * a schedule, whose first export runs one interval later. The human admin learns nothing about it, the operator (CLI)
 * sees it with its owner and finds its file for recovery without either. The next due export after the role is revoked
 * writes no file and suspends the schedule. Two intervals of 60 s, the shortest one, pass here.
 */
async function userBackupRoles({ admin, reader }, projectId) {
  const label = "exports/better-auth", target = join(root, "installed-exports");
  const call = jar => (operation, input, key) => jar.call(`/api/operations/${operation}`, input, key ? { "Idempotency-Key": key } : {});
  const human = call(reader.jar), administrator = call(admin), operator = (operation, input) => json(currentCli, ["user-backup", operation, "--input-stdin"], {}, input);
  const hidden = { status: 404, body: operationRefusal("resource_not_found", "not_found", 404, "none") }, hiddenWrite = { status: 404, body: mutationRefusal("resource_not_found", "not_found", 404) };
  const change = async operation => {
    const { revision } = await json(currentCli, ["role", "list", projectId]);
    await json(currentCli, roleArgs(operation, { projectId, accountId: reader.accountId, role: "maintainer", expectedRevision: revision }));
  };
  const input = { projectId, scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 60, retainCount: 2, retainDays: 30 }, key = "installed-export-create";
  const files = async () => (await readdir(target, { recursive: true, withFileTypes: true })).filter(entry => entry.isFile()).length;
  await start(currentCli, currentRoot, undefined, ["--user-backup-enabled", "--user-backup-scopes", input.scope, "--user-backup-projects", projectId,
    "--user-backup-target", `local=${target}`, "--user-backup-min-interval-seconds", "60"]);
  try {
    assert.deepEqual(await human("user_backup.save", input), hiddenWrite, `${label}: no role, no schedule`);
    await change("role.grant");
    const asked = Date.now(), created = testRunValue(await human("user_backup.save", input, key), `${label}: create`), { scheduleId } = created;
    assert.deepEqual(created, { scheduleId, projectId, version: 1 }, `${label}: the receipt`);
    assert.deepEqual(testRunValue(await human("user_backup.save", input, key), `${label}: replay`), created, `${label}: the key returns its first receipt`);
    const latest = async () => testRunValue(await human("user_backup.status", { limit: 1 }), `${label}: status`).results[0];
    const exported = await wait(async () => { const result = await latest(); return result?.finishedAt ? result : null; }, 90_000);
    assert.deepEqual([exported.scheduleId, exported.state, exported.available], [scheduleId, "succeeded", true], `${label}: the export succeeded`);
    assert(Date.parse(exported.dueAt) >= asked + 60_000, `${label}: the first export is due one interval after the save`);
    const { executionId } = exported, artifact = testRunValue(await human("user_backup.artifact", { executionId }), `${label}: the owner reads the file`);
    assert.deepEqual([artifact.executionId, artifact.data.project.id], [executionId, projectId], `${label}: the file is that of the project`);

    const listed = testRunValue(await administrator("user_backup.overview", {}), `${label}: the admin's overview`);
    assert.deepEqual(listed.schedules, [], `${label}: another account sees no schedule`);
    assert.deepEqual(testRunValue(await administrator("user_backup.status", {}), `${label}: the admin's results`), { results: [], nextCursor: null }, `${label}: another account sees no result`);
    for (const id of [executionId, MISSING_TOKEN]) assert.deepEqual(await administrator("user_backup.artifact", { executionId: id }), hidden, `${label}: a foreign and a missing file answer alike`);
    for (const id of [scheduleId, MISSING_TOKEN]) assert.deepEqual(await administrator("user_backup.save", { ...input, scheduleId: id, expectedVersion: 1 }), hiddenWrite, `${label}: a foreign and a missing schedule answer alike`);
    const seen = (await operator("user_backup.overview", {})).schedules;
    assert.deepEqual(seen.map(schedule => [schedule.scheduleId, schedule.owner, schedule.own]), [[scheduleId, { kind: "account", accountId: reader.accountId }, false]], `${label}: the operator sees the owner`);
    const { items } = await operator("user_export.recovery_list", {});
    assert.deepEqual(items.map(item => [item.executionId, Object.keys(item).sort()]), [[executionId, ["bytes", "dueAt", "executionId", "finishedAt", "recoveryState", "state"]]], `${label}: recovery names no path, owner or project`);

    await change("role.revoke");
    const written = await files();
    const suspended = await wait(async () => (await operator("user_backup.overview", {})).schedules.find(schedule => schedule.suspended), 90_000);
    assert.deepEqual([suspended.scheduleId, suspended.suspended, suspended.lastResult.state, suspended.lastResult.reason], [scheduleId, "permission_lost", "denied", "permission_lost"], `${label}: the revoked role suspends the schedule`);
    assert.equal(await files(), written, `${label}: the refused export wrote no file`);
    assert.deepEqual(await human("user_backup.artifact", { executionId }), hidden, `${label}: nor does the owner read its file any more`);
  } finally { await stop(); }
  userBackupEvidence.roles = { callers: ["human without a role (cookie)", "human maintainer (cookie)", "human admin (cookie)", "operator (CLI)"], exported: "one interval after the save",
    otherAccount: "no schedule, result or file", revokedRole: "suspended with permission_lost, no file written", replayed: ["user_backup.save"] };
}
/**
 * D3-11, the installation backups in better-auth: the permission alone decides who reads and who asks for a copy, and
 * the operator's `--backup-ui-actions` limits the network beside it. No answer names a path of this host. The restore
 * itself, with the way back through the fence, runs on an installation of its own in package-smoke.mjs.
 * `releasedKey` is the key of the one copy the public release made here before the upgrade, or null without one.
 */
async function backupRoles({ admin, reader }, releasedKey) {
  const label = "backups/better-auth", target = join(root, "installed-backups"), confirmation = "replace-entire-installation";
  const call = jar => (operation, input, key) => jar.call(`/api/operations/${operation}`, input, key ? { "Idempotency-Key": key } : {});
  const human = call(reader.jar), administrator = call(admin), operator = (...args) => json(currentCli, ["backup", ...args]);
  const denied = { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") }, forbidden = { status: 403, body: mutationRefusal("permission_denied", "forbidden", 403) };
  await start(currentCli, currentRoot, undefined, ["--backup-dir", target, "--backup-ui-actions", "create"]);
  try {
    const empty = testRunValue(await administrator("backup.overview", {}), `${label}: the admin's overview`);
    assert.deepEqual([empty.copies, empty.policy.destinations, empty.policy.networkActions], [[], [{ id: "default" }], ["create"]], `${label}: no copy yet`);
    // The request history is a record beside the database, so the released one outlives the upgrade. Its name for the local operator still answers to the key.
    assert.deepEqual(empty.operations.map(entry => entry.state), releasedKey ? ["succeeded"] : [], `${label}: only the released request is in the history`);
    if (releasedKey) {
      assert.deepEqual(await operator("status", "--idempotency-key", releasedKey, "--request", "create"), { kind: "create", ...empty.operations[0] }, `${label}: the operator finds the released request by its key`);
      assert.deepEqual(await administrator("backup.status", { idempotencyKey: releasedKey, request: "create" }), { status: 404, body: operationRefusal("backup_not_found", "not_found", 404, "none") }, `${label}: an account does not own the released request`);
    }
    for (const [operation, input] of [["backup.overview", {}], ["backup.monitor", {}], ["backup.remote_status", {}], ["backup.preview", { backupId: MISSING_COPY }], ["backup.status", { operationId: MISSING_TOKEN }]]) {
      assert.deepEqual(await human(operation, input), denied, `${label}: ${operation} without backups:manage`);
    }
    for (const [operation, input] of [["backup.create", {}], ["backup.restore", { backupId: MISSING_COPY, confirmation }], ["backup.remote_reupload", { backupId: MISSING_COPY }], ["backup.remote_retry", { backupId: MISSING_COPY, generation: 1 }]]) {
      assert.deepEqual(await human(operation, input, `installed-refused-${operation}`), forbidden, `${label}: ${operation} without backups:manage`);
    }
    assert.deepEqual(testRunValue(await administrator("backup.overview", {}), `${label}: after the refusals`), empty, `${label}: a refused caller asked for no copy`);
    const key = "installed-account-copy", created = testRunValue(await administrator("backup.create", {}, key), `${label}: the admin asks for a copy`);
    assert.deepEqual(testRunValue(await administrator("backup.create", {}, key), `${label}: replay`), created, `${label}: the key returns its first receipt`);
    const { operationId, backupId } = created;
    const done = await wait(async () => { const status = testRunValue(await administrator("backup.status", { operationId }), `${label}: status`); return ["queued", "running"].includes(status.state) ? null : status; }, 60_000);
    assert.deepEqual([done.kind, done.state, done.backupId], ["create", "succeeded", backupId], `${label}: the copy succeeded`);
    assert.deepEqual(testRunValue(await administrator("backup.status", { idempotencyKey: key, request: "create" }), `${label}: status by key`), done, `${label}: the account finds its request by its key`);
    const preview = testRunValue(await administrator("backup.preview", { backupId }), `${label}: preview`);
    assert.deepEqual([preview.scope, preview.schemaVersion, preview.backup.verification], ["entire-installation", CURRENT_SCHEMA, "verified"], `${label}: the copy is whole`);
    assert.deepEqual(await administrator("backup.restore", { backupId, confirmation }, "installed-unallowed-restore"), { status: 409, body: mutationRefusal("backup_policy", "conflict", 409) }, `${label}: the operator allowed no restore over the network`);
    for (const operation of ["backup.create", "backup.restore"]) {
      assert.deepEqual(await administrator(operation, { path: target, ...(operation === "backup.restore" ? { confirmation } : {}) }, `installed-path-${operation}`), { status: 403, body: mutationRefusal("backup_path_not_permitted", "forbidden", 403) }, `${label}: ${operation} takes no host path from an account`);
    }
    assert.equal((await human("backup.status", { operationId })).status, 403, `${label}: nor does the other account read the finished request`);
    // The operator sees the same installation; another principal's request is found by its ID, not by its key.
    const seen = await operator("overview"); assert.deepEqual(seen.copies.map(copy => copy.id), [backupId], `${label}: the operator sees the copy`);
    assert.deepEqual(await operator("status", operationId), done, `${label}: the operator reads the request by its ID`);
    assert.deepEqual(await refusal(currentCli, ["backup", "status", "--idempotency-key", key, "--request", "create"]), operationRefusal("backup_not_found", "not_found", 404, "none"), `${label}: a key belongs to whoever gave it`);
    for (const [args, answer] of [[["now"], "backup now was removed. Use: backup create"], [["list"], "backup list was removed. Use: backup overview"]]) {
      const removed = await command(currentCli, ["backup", ...args]);
      assert.deepEqual([removed.code, removed.stdout, removed.stderr.trim().split("\n").at(-1)], [1, "", answer], `${label}: backup ${args[0]} is removed`);
    }
    assert(!JSON.stringify([created, done, preview, seen]).includes(root), `${label}: no answer names a path of this host`);
  } finally { await stop(); }
  backupEvidence.roles = { callers: ["human without backups:manage (cookie)", "human admin (cookie)", "operator (CLI)"], copy: "created, previewed and read by its account", unpermitted: "every operation refused, no request recorded",
    networkPolicy: "restore not allowed: backup_policy", hostPath: "refused from an account, in no answer", replayed: ["backup.create"],
    releasedHistory: releasedKey ? "one request of the public release kept, found by the operator's key" : "none in this lane" };
}
/**
 * D3-8a, the roles in better-auth, with the clients of {@link testRunRoles}: without a role nothing is visible, a reader
 * reads its project's storage, logs and Godot Web state and changes nothing, an operator agent manages no storage, and
 * only the human admin (cookie) uses the installation-wide operations.
 */
async function systemRoles({ none, reader, agent, human }, { registrationId, worktreePath }) {
  const label = "system/better-auth", target = { registrationId, worktreePath };
  const hidden = { status: 404, body: operationRefusal("resource_not_found", "not_found", 404, "none") }, denied = { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") };
  const forbidden = { status: 403, body: mutationRefusal("permission_denied", "forbidden", 403) };
  const projectReads = ["storage.read", "runtime_logs.read", "godot_web.status"], installationReads = ["capacity.detail_read", "diagnostics.mcp", "directory.browse"];
  for (const operation of projectReads) {
    assert.deepEqual(await none(operation, { registrationId }), hidden, `${label}: ${operation} without a role`);
    testRunValue(await reader(operation, { registrationId }), `${label}: the reader calls ${operation}`);
  }
  assert.deepEqual(await none("capacity.read", {}), denied, `${label}: no role, no server limit`);
  assert.deepEqual(testRunValue(await reader("capacity.read", {}), `${label}: the reader reads the server limit`).holders, [], `${label}: no slot holder for a reader`);
  for (const operation of installationReads) {
    assert.deepEqual(await reader(operation, {}), denied, `${label}: ${operation} is not a reader's`);
    testRunValue(await human(operation, {}), `${label}: the human admin calls ${operation}`);
  }
  for (const [name, call] of [["reader", reader], ["operator agent", agent]]) {
    assert.deepEqual(await call("storage.refresh", target), forbidden, `${label}: a ${name} refreshes no storage`);
    assert.deepEqual(await call("capacity.set", { enabled: false, limit: 1 }), forbidden, `${label}: a ${name} sets no server limit`);
  }
  assert.deepEqual(await reader("godot_web.rebuild", { registrationId }), forbidden, `${label}: a reader requests no export`);
  const key = "installed-role-storage-refresh", refreshed = testRunValue(await human("storage.refresh", target, key), `${label}: the human admin refreshes storage`);
  assert.deepEqual(testRunValue(await human("storage.refresh", target, key), `${label}: replay`), refreshed, `${label}: the key returns its first receipt`);
  systemEvidence.roles = { callers: ["agent without a role", "reader agent", "operator agent", "human admin (cookie)"], projectReads, installationReads: "administrators only", writes: "human admin" };
}
/** D3-12: the worker of the remote verification steps, the presets it is registered for and what its check prints. */
const REMOTE_WORKER = "installed-worker", REMOTE_PRESETS = ["node:test", "node:test:hold"], REMOTE_OUTPUT = "installed remote evidence";
/** Set by the token step: the project and its registered worker on the broker, the one commit, and the worker's installation. */
let remoteFixture = null;
/** The runs of the fixture's check on the worker, in all modes together: each one appends a line. */
const remoteRuns = async () => existsSync(join(root, "remote-runs")) ? (await readFile(join(root, "remote-runs"), "utf8")).split("\n").filter(Boolean).length : 0;
const remoteAttempts = requestId => observe(db => db.prepare("SELECT count(*) n FROM remote_verification_attempts WHERE request_id=?").get(requestId).n);
/** The repository both installations know: a check that counts its runs, and one that only a cancellation ends. */
async function remoteRepository() {
  const repo = join(root, "worker-registration"); await mkdir(repo);
  await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node check.mjs", "test:hold": "node hold.mjs" } }));
  await writeFile(join(repo, "check.mjs"), `import { appendFileSync } from "node:fs";\nappendFileSync(${JSON.stringify(join(root, "remote-runs"))}, "run\\n");\nconsole.log(${JSON.stringify(REMOTE_OUTPUT)});\n`);
  await writeFile(join(repo, "hold.mjs"), "setTimeout(() => {}, 120_000);\n");
  const gitEnv = { ...env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@invalid.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@invalid.test" };
  for (const args of [["init", "-q", "-b", "main"], ["add", "."], ["commit", "-q", "-m", "worker fixture"]]) await bounded("git", args, { cwd: repo, env: gitEnv });
  return { repo, commitSha: (await bounded("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim() };
}
/** The worker's own installation: other data and state directories, its registration of the project and its private clone. */
async function remoteWorkerInstallation(repo) {
  const directory = name => join(root, `remote-worker-${name}`), originalArgs = directoryArgs;
  // The worker refuses a directory others can write to, whatever this process's umask.
  for (const name of ["data", "state", "workspaces", "source"]) await mkdir(directory(name), { mode: 0o700 });
  await bounded("git", ["clone", "-q", repo, directory("source")]);
  directoryArgs = ["--data-dir", directory("data"), "--state-dir", directory("state")];
  try {
    await json(currentCli, ["auth", "token", "generate"]);
    const created = await json(currentCli, ["projects", "create", "--name", "Worker checkout", "--repository", repo, "--port", String(await freePort()), "--preset", "none"]);
    return { args: directoryArgs, state: directory("state"), workspaceRoot: directory("workspaces"), sourceCachePath: directory("source"), localProjectId: projectWithRegistration(created, "Worker checkout") };
  } finally { directoryArgs = originalArgs; }
}
/** Runs `action` while the installed worker process polls the running broker with `credential` (none in open mode). */
async function withRemoteWorker(credential, action) {
  const { args, state, workspaceRoot, sourceCachePath, localProjectId } = remoteFixture.installation;
  const config = join(root, "remote-worker.json"), tokenFile = join(root, "remote-worker.token");
  if (credential) await writeFile(tokenFile, `${credential}\n`, { mode: 0o600 });
  await writeFile(config, JSON.stringify({ version: 1, worker: { workerId: REMOTE_WORKER, origin: `https://127.0.0.1:${workerPort}`, ...(credential ? { tokenFile } : {}), workspaceRoot,
    mappings: [{ projectId: remoteFixture.registration.projectId, localProjectId, sourceCachePath, sourceRemote: "origin", presetIds: REMOTE_PRESETS }] } }));
  const child = spawn(process.execPath, [currentCli, "start", ...args, "--remote-verification-config", config, "--service-mode", "--host", "127.0.0.1", "--port", String(await freePort()),
    "--no-mcp", "--web-root", join(currentRoot, "out"), "--no-open"], { cwd: root, env: { ...env, NODE_EXTRA_CA_CERTS: join(root, "worker.crt") }, stdio: ["ignore", "pipe", "pipe"] });
  children.add(child);
  let output = "", result;
  for (const stream of [child.stdout, child.stderr]) stream.setEncoding("utf8").on("data", chunk => { output = (output + chunk).slice(-OUTPUT_WINDOW); });
  try {
    await wait(async () => {
      assert.equal(child.exitCode, null, "The installed worker exited before readiness.");
      try { return JSON.parse(await readFile(join(state, "service-access.json"), "utf8")).pid === child.pid; } catch { return false; }
    });
    result = await action();
  } finally {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await wait(() => child.exitCode !== null || child.signalCode !== null, 15_000); children.delete(child);
  }
  assert.equal(child.exitCode, 0, "The installed worker drains and exits normally.");
  const written = output + await readFile(join(state, "logs", "controller.log"), "utf8");
  if (credential) for (const needle of [credential, credential.slice(-64)]) assert(!written.includes(needle), "The worker writes its credential nowhere.");
  assert.deepEqual(await readdir(workspaceRoot), [], "The worker leaves no workspace.");
  return result;
}
/** The request's status once `reached` accepts it. */
const remoteStatus = (read, requestId, label, reached = status => ["completed", "cancelled"].includes(status.phase)) => wait(async () => {
  const status = testRunValue(await read("remote_verification.get", { requestId }), `${label}: status`);
  if (reached(status)) return status;
  await new Promise(accept => setTimeout(accept, 200)); return null;
}, 60_000);
/** One keyed request of `call`, followed by `read` until the installed worker has executed it, exactly once. */
async function remoteExecution(label, { call, read }) {
  const { registration: { projectId }, commitSha } = remoteFixture, runs = await remoteRuns(), key = `installed-remote-${label}`;
  const input = { projectId, workerId: REMOTE_WORKER, commitSha, presetId: "node:test" };
  const submitted = testRunValue(await call("remote_verification.submit", input, key), `${label}: submit`), { requestId } = submitted;
  assert.deepEqual(submitted, { requestId, ...input, phase: "pending", createdAt: submitted.createdAt });
  assert.deepEqual(testRunValue(await call("remote_verification.submit", input, key), `${label}: replay`), submitted, `${label}: the key returns its first answer`);
  const status = await remoteStatus(read, requestId, label);
  assert.deepEqual([status.phase, status.attempt?.phase, status.attempt?.executedCommitSha, status.attempt?.failureKind, status.attempt?.errorCode, status.own, status.executionUncertain, status.cancellationRequested],
    ["completed", "succeeded", commitSha, null, null, true, false, false], `${label}: the outcome`);
  assert.deepEqual([status.report?.phase, status.report?.exitCode, status.report?.execution?.cleanup, status.report?.source?.finishCommitSha], ["succeeded", 0, "confirmed", commitSha], `${label}: the worker's evidence`);
  const output = testRunValue(await read("remote_verification.get_logs", { requestId }), `${label}: logs`);
  assert.deepEqual([output.requestId, output.attemptId], [requestId, status.attempt.attemptId]);
  assert(output.logs.some(line => line.includes(REMOTE_OUTPUT)), `${label}: the output arrived`);
  assert(!JSON.stringify(status).includes(REMOTE_OUTPUT) && !JSON.stringify(status).includes(root), `${label}: the status carries neither output nor a path of the worker`);
  assert.deepEqual([await remoteRuns(), remoteAttempts(requestId)], [runs + 1, 1], `${label}: executed exactly once`);
  return { requestId, status, output };
}
/**
 * D3-12 in open mode: a worker listener that others can reach authenticates nobody. The start is refused, and nothing
 * listens; with the acknowledgement it runs, for the moment of one poll, and the log says so.
 */
async function exposedWorkerListener() {
  const port = await freePort(), mcpPort = await freePort([port]), config = await workerListenerConfig([port, mcpPort], { host: "0.0.0.0" });
  const refused = await command(currentCli, ["start", "--remote-verification-config", config, "--service-mode", "--host", "127.0.0.1", "--port", String(port), "--mcp-port", String(mcpPort),
    "--public-url", origin, "--web-root", join(currentRoot, "out"), "--no-open"]);
  const reason = refused.stderr.trim().split("\n").at(-1);
  assert.deepEqual([refused.code, reason.startsWith("worker_listener_open_mode_exposed: "), reason.includes("listener.acknowledgeOpenModeExposure")], [1, true, true], "The exposed start is refused by name.");
  for (const closed of [port, mcpPort, workerPort]) await new Promise((accept, reject) => {
    const socket = createConnection({ host: "127.0.0.1", port: closed });
    socket.once("connect", () => { socket.destroy(); reject(new Error("A refused start listens.")); }); socket.once("error", () => accept());
  });
  assert.deepEqual(ownerLocks(), [false, false], "The refused start left no lock.");
  await start(currentCli, currentRoot, undefined, [], { host: "0.0.0.0", acknowledgeOpenModeExposure: true });
  assert.equal((await workerOperation(null, "worker.poll", { version: 2, workerId: REMOTE_WORKER })).status, 200, "The acknowledged listener answers.");
  await stop();
  assert((await readFile(join(directoryArgs[3], "logs", "controller.log"), "utf8")).includes("remote_verification.open_mode_exposure_acknowledged"), "The log names the acknowledged exposure.");
  remoteEvidence.exposure = { host: "every interface", refused: "worker_listener_open_mode_exposed", listening: false, acknowledged: "starts and is logged" };
}
/** D3-12 in open mode: token mode's registration still holds, no credential is involved. Returns a request nobody was assigned. */
async function remoteVerificationOpen() {
  const { registration, registered, commitSha } = remoteFixture, client = await operationsClient("installed-remote-open", undefined);
  try { assert.deepEqual(testRunValue(await testRunCall(client)("worker.register", registration), "open: register over MCP"), registered, "The same registration keeps its generation."); }
  finally { await closeClient(client); }
  assert.deepEqual(await workerOperation(storedCredential, "worker.poll", { version: 2, workerId: REMOTE_WORKER }), { status: 401, body: operationRefusal("credential_in_open_mode") });
  await withRemoteWorker(null, () => remoteExecution("open", { call: bearerCall(undefined), read: bearerRead(undefined) }));
  remoteEvidence.modes.open = { registered: "mcp, the generation of token mode", submitted: "api, replayed", worker: "installed process, no credential", outcome: "succeeded", executions: 1 };
  return testRunValue(await bearerCall(undefined)("remote_verification.submit", { projectId: registration.projectId, workerId: REMOTE_WORKER, commitSha, presetId: "node:test" }), "open: an unstarted request")
    .requestId;
}
/**
 * D3-12 in better-auth: the submitter and the executor are two agents, each decided on by its own current roles.
 * The human administrator gives the worker its executor; a worker ID authenticates nobody.
 */
async function remoteVerificationRoles(admin, { roleless, installationToken }) {
  const label = "remote verification/better-auth", { registration, commitSha } = remoteFixture, { projectId } = registration;
  const human = (operation, input, key) => admin.call(`/api/operations/${operation}`, input, key ? { "Idempotency-Key": key } : {});
  const forbidden = reason => ({ status: 403, body: mutationRefusal(reason, "forbidden", 403) });
  const roles = { executor: "executor", submitter: "operator", other: "operator" }, agents = {};
  const change = async (name, verb) => {
    const { revision } = await json(currentCli, ["role", "list", projectId]);
    await json(currentCli, roleArgs(`role.${verb}`, { projectId, accountId: agents[name].accountId, role: roles[name], expectedRevision: revision }));
  };
  for (const name of Object.keys(roles)) {
    const { accountId } = (await json(currentCli, ["account", "create", "agent"])).account;
    agents[name] = { accountId, token: delivered(await json(currentCli, ["account", "token-issue", accountId]), accountId).token };
    await change(name, "grant");
  }
  const poll = (secret, workerId = REMOTE_WORKER) => workerOperation(secret, "worker.poll", { version: 2, workerId });
  const nothing = { status: 200, body: { version: 2, assignments: [], cancellations: [] } };

  // 1. The registration. The executor role alone makes nobody this worker.
  const asExecutor = { ...registration, accountId: agents.executor.accountId };
  assert.deepEqual(await poll(agents.executor.token), forbidden("worker_not_registered"), `${label}: not registered yet`);
  assert.deepEqual(await bearerCall(agents.submitter.token)("worker.register", asExecutor), forbidden("human_only"), `${label}: an agent registers no worker`);
  for (const [input, reason, category, status] of [[registration, "worker_account_required", "invalid_request", 400], [asExecutor, "worker_executor_differs", "conflict", 409],
    [{ ...registration, accountId: MISSING_ACCOUNT, replaceExecutor: true }, "worker_account_unavailable", "conflict", 409]]) {
    assert.deepEqual(await human("worker.register", input), { status, body: mutationRefusal(reason, category, status) }, `${label}: ${reason}`);
  }
  const replaced = { ...asExecutor, replaceExecutor: true }, registerKey = "installed-remote-executor";
  const registered = testRunValue(await human("worker.register", replaced, registerKey), `${label}: register`);
  assert.deepEqual(registered, { ...asExecutor, generation: 2 });
  assert.deepEqual(testRunValue(await human("worker.register", replaced, registerKey), `${label}: register replay`), registered, `${label}: the key replays the registration`);

  // 2. Only the registered account polls, whatever worker ID a caller names.
  assert.deepEqual(await poll(null), { status: 401, body: operationRefusal("credential_required") });
  assert.deepEqual(await poll(storedCredential), { status: 401, body: operationRefusal("invalid_credential") });
  assert.deepEqual(await poll(installationToken), { status: 401, body: operationRefusal("installation_token_in_account_mode") });
  assert.deepEqual(await poll(agents.submitter.token), forbidden("worker_not_registered"), `${label}: another account with the right worker ID`);
  assert.deepEqual(await poll(agents.executor.token, "unknown-worker"), forbidden("worker_not_registered"), `${label}: an unknown worker ID`);

  const client = await operationsClient("installed-remote-submitter", agents.submitter.token), submitter = testRunCall(client), other = bearerCall(agents.other.token);
  try {
    // 3. A role withdrawn from either side leaves the request without an assignment.
    const input = { projectId, workerId: REMOTE_WORKER, commitSha, presetId: "node:test:hold" };
    const held = testRunValue(await submitter("remote_verification.submit", input), `${label}: submit`).requestId;
    for (const name of ["executor", "submitter"]) {
      await change(name, "revoke");
      assert.deepEqual(await poll(agents.executor.token), nothing, `${label}: no assignment without the role of the ${name}`);
      await change(name, "grant");
    }
    assert.equal(remoteAttempts(held), 0, `${label}: nothing was assigned`);
    // What a submitter without its role left behind, an administrator ends.
    const left = testRunValue(await submitter("remote_verification.submit", input), `${label}: submit another`).requestId;
    await change("submitter", "revoke");
    const ending = testRunValue(await human("remote_verification.cancel", { requestId: left }, "installed-remote-admin-cancel"), `${label}: an administrator cancels`);
    assert.deepEqual(ending, { requestId: left, phase: "cancelled", cancellationRequested: true });
    await change("submitter", "grant");
    const hidden = { status: 404, body: operationRefusal("resource_not_found", "not_found", 404, "none") };
    for (const requestId of [held, MISSING_TOKEN]) assert.deepEqual(await bearerRead(roleless)("remote_verification.get", { requestId }), hidden, `${label}: without a role an existing and a missing request answer alike`);

    // 4. With both roles back the installed worker takes the waiting request; another submitter cannot cancel it, its submitter and an administrator can.
    await withRemoteWorker(agents.executor.token, async () => {
      const running = await remoteStatus(submitter, held, label, status => status.attempt?.phase === "running");
      assert.deepEqual(await other("remote_verification.cancel", { requestId: held }), forbidden("not_submitter"), `${label}: another submitter does not cancel it`);
      assert.equal(testRunValue(await submitter("remote_verification.cancel", { requestId: held }, "installed-remote-cancel"), `${label}: cancel`).cancellationRequested, true);
      const ended = await remoteStatus(submitter, held, label);
      assert.deepEqual([ended.phase, ended.attempt.phase, ended.attempt.attemptId, ended.report.execution.cleanup, ended.executionUncertain],
        ["cancelled", "cancelled", running.attempt.attemptId, "confirmed", false], `${label}: the worker ended the run`);
      const { requestId, status, output } = await remoteExecution("better-auth", { call: submitter, read: submitter });
      const seen = testRunValue(await other("remote_verification.get", { requestId }), `${label}: another operator reads`);
      assert.deepEqual([seen.own, seen.attempt], [false, status.attempt], `${label}: the same outcome, not its own request`);
      assert.deepEqual(testRunValue(await other("remote_verification.get_logs", { requestId }), `${label}: another operator's logs`), output);
      const foreign = { version: 2, workerId: REMOTE_WORKER, report: { attemptId: status.attempt.attemptId, localRunId: "foreign-run", sequence: 1, phase: "preparing", logs: [] } };
      assert.deepEqual(await workerOperation(agents.other.token, "worker.report", foreign), forbidden("permission_denied"), `${label}: only the executor reports`);
    });
  } finally { await closeClient(client); }
  for (const { accountId } of Object.values(agents)) await json(currentCli, ["account", "disable", accountId]);
  assert.deepEqual(await poll(agents.executor.token), { status: 401, body: operationRefusal("invalid_credential") }, `${label}: a disabled account's worker`);
  remoteEvidence.modes["better-auth"] = { registered: "api, human admin, replayed, generation 2 with the replaced executor", submitted: "mcp, agent with the operator role, replayed",
    worker: "installed process, token of an agent with the executor role", outcome: "succeeded", executions: 1,
    registrationRefusals: ["human_only", "worker_account_required", "worker_executor_differs", "worker_account_unavailable"],
    pollRefusals: ["credential_required", "invalid_credential", "installation_token_in_account_mode", "worker_not_registered"],
    withdrawnRole: { executor: "no assignment", submitter: "no assignment" }, cancel: { submitter: "cancelled, cleanup confirmed", others: "not_submitter", administrator: "cancelled while waiting" }, foreignReport: "permission_denied", withoutRole: "resource_not_found" };
}
/**
 * D3-7, the roles of a project's test runs in better-auth: three new agents (none, reader, operator on this project),
 * the signed-in human admin over the cookie and the local operator over the CLI. A caller without a role cannot tell a
 * run from a missing one; a reader reads status and logs but changes nothing; an operator agent enqueues, and cancels
 * only from the session that enqueued. When that session is gone, the human admin stops the run with a reason. Only
 * administrators see the audit. The agents are disabled at the end.
 */
async function testRunRoles(admin, { registrationId, projectId, worktreePath }) {
  const label = "test runs/better-auth", hidden = operationRefusal("resource_not_found", "not_found", 404, "none");
  const forbidden = { status: 403, body: mutationRefusal("permission_denied", "forbidden", 403) };
  const human = (operation, input, key) => admin.call(`/api/operations/${operation}`, input, key ? { "Idempotency-Key": key } : {});
  const agents = {};
  for (const role of ["none", "reader", "operator"]) {
    const { accountId } = (await json(currentCli, ["account", "create", "agent"])).account;
    agents[role] = { accountId, token: delivered(await json(currentCli, ["account", "token-issue", accountId]), accountId).token };
    if (role === "none") continue;
    const { revision } = await json(currentCli, ["role", "list", projectId]);
    await json(currentCli, roleArgs("role.grant", { projectId, accountId, role, expectedRevision: revision }));
  }
  const opened = {};
  try {
    for (const name of ["none", "reader", "operator", "elsewhere"]) {
      opened[name] = await operationsClient(`installed-test-role-${name}`, agents[name === "elsewhere" ? "operator" : name].token);
    }
    const none = testRunCall(opened.none), reader = testRunCall(opened.reader), agent = testRunCall(opened.operator), elsewhere = testRunCall(opened.elsewhere);
    const target = { registrationId, worktreePath, presetId: "node:test:hold" }, key = "installed-role-enqueue";
    assert.deepEqual(await none("test_run.enqueue", target), { status: 404, body: mutationRefusal("resource_not_found", "not_found", 404) }, `${label}: no role, no registration`);
    assert.deepEqual(await reader("test_run.enqueue", target), forbidden, `${label}: a reader enqueues nothing`);
    const running = async (call, enqueueKey) => {
      const { runId } = testRunValue(await call("test_run.enqueue", target, enqueueKey), `${label}: the operator agent enqueues`);
      await wait(async () => testRunValue(await reader("test_run.read", { runId, compact: true }), `${label}: the reader reads`).phase === "running");
      return runId;
    };

    // 1. A running job of the operator agent: reads by role, then a cancel from its own session only.
    const cancelled = await running(agent, key);
    for (const runId of [cancelled, MISSING_TOKEN]) for (const operation of ["test_run.read", "test_run.logs", "test_run.summary", "test_run.admin_inspect"]) {
      assert.deepEqual(await none(operation, { runId }), { status: 404, body: hidden }, `${label}: ${operation} of an existing and a missing run answer alike without a role`);
    }
    const inspected = testRunValue(await reader("test_run.admin_inspect", { runId: cancelled }), `${label}: the reader inspects`);
    assert.deepEqual(["audit" in inspected, "requesterKind" in inspected.run, "command" in inspected.run], [false, false, true], `${label}: the reader sees the command, no requester and no audit`);
    for (const [operation, input] of [["test_run.cancel", { runId: cancelled }], ["test_run.admin_stop", { runId: cancelled, reason: "refused stop" }]]) {
      assert.deepEqual(await reader(operation, input), forbidden, `${label}: a reader cannot call ${operation}`);
    }
    assert.deepEqual(await agent("test_run.admin_stop", { runId: cancelled, reason: "refused stop" }), forbidden, `${label}: an operator agent has no administrative stop`);
    assert.deepEqual(await agent("test_queue.set", { limit: 1 }), forbidden, `${label}: an agent never sets the queue`);
    const foreign = { status: 403, body: mutationRefusal("not_originating_session", "forbidden", 403) };
    assert.deepEqual(await elsewhere("test_run.cancel", { runId: cancelled }), foreign, `${label}: another session of the same agent cannot cancel`);
    const found = testRunValue(await elsewhere("test_run.lookup_intent", { ...target, originalKey: key }), `${label}: lookup`);
    assert.deepEqual([found.outcome, found.status?.runId], ["found", cancelled], `${label}: the same credential finds its run from another session`);
    testRunValue(await agent("test_run.cancel", { runId: cancelled }, "installed-role-cancel"), `${label}: the originating session cancels`);
    assert.equal((await finishedRun(reader, cancelled, `${label}: read`)).phase, "cancelled");

    // 2. The originating session ends while its run executes: no agent can cancel, the human admin takes over.
    const orphan = await running(agent, "installed-role-orphan");
    await closeClient(opened.operator); delete opened.operator;
    assert.deepEqual(await elsewhere("test_run.cancel", { runId: orphan }), foreign, `${label}: the account's other session inherits no run`);
    const stop = { runId: orphan, reason: "originating session closed", waitMs: 10_000 }, stopKey = "installed-role-takeover";
    const stopped = testRunValue(await human("test_run.admin_stop", stop, stopKey), `${label}: the human admin stops the run`);
    assert.deepEqual([stopped.requestId, stopped.runId, stopped.action, stopped.outcome, stopped.after?.phase], [stopKey, orphan, "cancel", "confirmed", "cancelled"], `${label}: the takeover's result`);
    assert.deepEqual(testRunValue(await human("test_run.admin_stop", stop, stopKey), `${label}: takeover replay`), stopped, `${label}: the key returns the first result`);
    const again = await cliTestRun("test_run.admin_stop", { runId: orphan, reason: "already stopped", waitMs: 0 }, "installed-role-cli-stop");
    assert.deepEqual([again.action, again.outcome], ["none", "confirmed"], `${label}: the operator's stop of a finished run changes nothing`);
    const audit = testRunValue(await human("test_run.admin_inspect", { runId: orphan }), `${label}: the human admin inspects`);
    assert.equal(audit.run.requesterKind, "agent", `${label}: the requester's class`);
    assert(audit.audit.some(entry => entry.requestId === stopKey && entry.event === "test_run.admin_stop_result" && entry.outcome === "confirmed" && entry.reason === stop.reason),
      `${label}: the takeover is audited with its reason`);
    assert.deepEqual(await cliTestRun("test_run.admin_inspect", { runId: orphan }), audit, `${label}: the operator reads the same inspection`);

    // 3. The queue: any project role reads it, only an administrator sets it.
    const queue = testRunValue(await reader("test_queue.read", {}), `${label}: the reader reads the queue`);
    assert.deepEqual(await none("test_queue.read", {}), { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") }, `${label}: no role, no queue`);
    assert.deepEqual(testRunValue(await human("test_queue.set", { limit: queue.limit }), `${label}: the human admin sets the queue`), queue, `${label}: the same limit changes nothing`);
    await systemRoles({ none, reader, agent: elsewhere, human }, { registrationId, worktreePath });
    testRunEvidence.roles = { callers: ["agent without a role", "reader agent", "operator agent", "human admin (cookie)", "operator (CLI)"], cancel: "originating session only",
      takeover: { by: "human admin", action: stopped.action, outcome: stopped.outcome, replayed: true }, audit: "administrators only", queue: "read with any role, set by an administrator" };
  } finally { for (const client of Object.values(opened)) await closeClient(client); }
  for (const { accountId } of Object.values(agents)) await json(currentCli, ["account", "disable", accountId]);
}
/**
 * Every path refuses an agent token that no longer authenticates: the operations API and MCP, the replay of the role
 * agent's earlier Knowledge write on both, and an unbound MCP request; the removed addresses say nothing about it.
 */
async function tokenRefused(token, label) {
  const { input, key } = roleFixture.write, refused = { status: 401, body: operationRefusal("invalid_credential") };
  assert.deepEqual(await bearerCall(token)("session.describe", {}), refused, `${label}: session.describe`);
  assert.deepEqual(await bearerCall(token)("knowledge.create_thread", input, key), refused, `${label}: the earlier Knowledge write's replay over the API`);
  assert.deepEqual(await mcpThreadCall(token, input, key), refused.body, `${label}: the earlier Knowledge write's replay over MCP`);
  await credentialRejected(mcpURL, token, "invalid_credential"); await knowledgeRouteRetired(token, roleFixture.projectId);
}
/**
 * D3-1c, the token lifecycle on the installed package, with the role agent: its one token from the operator's offline
 * issue, and its earlier Knowledge write. Refusals come first, none with an effect. A fresh human admin then issues a
 * new token with a key: the first answer delivers it once and replaces the old token at once (its connected client, the
 * API, MCP, the legacy endpoints and the replay of its earlier write are refused). That answer is then treated as lost:
 * the replay of the same request returns the receipt alone. The repair is a deliberate new issue under a new key, by the
 * operator through the connected CLI (replayed by the CLI and the raw socket); it replaces the lost token, which never
 * works again, and the first key still answers only its original receipt. The new token authenticates and, with a role
 * again, the same account replays its earlier write unchanged. The admin revokes the new token with a key, which ends
 * its connected client and every path at once; replays answer the original results, and a redundant revoke changes
 * nothing. One active token at a time, one audit row per change, records completed under their authors, no delivered
 * token in the database, a copy of it, the records, the audit or the controller's output, and no credential use
 * recorded by the operations surface.
 */
async function tokenLifecycle(admin, humanId) {
  const { projectId, agent, otherAgentId } = roleFixture, prior = roleFixture.write, fresh = baseline === "fresh";
  const call = (id, input, key) => admin.call(`/api/operations/${id}`, input, key ? { "Idempotency-Key": key } : {});
  const cookie = { actor: humanId, method: "provider_session" }, socket = { actor: OPERATOR, method: "local_socket" };
  const conflict = { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) }, denied = { status: 401, body: operationRefusal("invalid_credential") };
  const issueKey = `installed-token-issue-${baseline}`, rotateKey = `installed-token-rotate-${baseline}`, revokeKey = `installed-token-revoke-${baseline}`;
  const T0 = { id: agent.credentialId, token: agent.token };
  mark("token-preconditions");
  const auditMark = tokenAudit(agent.id).length, threads = threadsBy(agent.id), history = historyWatermark(), usage = credentialUsage(agent.id);
  assert.deepEqual(activeCredentials(agent.id), [T0.id], "The role agent holds exactly its one token from the operator.");
  // 1. Refusals before any effect: no account, a human, a disabled agent, tokens the account does not hold, malformed
  // input, an agent caller and a revoked credential. Nothing is written, retained or audited.
  const before = tokenState();
  const one = sql => observe(db => db.prepare(sql).get())?.id;
  const disabledAgent = one("SELECT id FROM remote_principals WHERE kind='agent' AND status='revoked' ORDER BY id LIMIT 1");
  // D3-12: nothing creates a worker principal or a worker token any more; the unit tests keep their refusals.
  assert.equal(one("SELECT id FROM remote_principals WHERE kind='worker' LIMIT 1") ?? one("SELECT id FROM principal_credentials WHERE kind='worker_token' LIMIT 1"), undefined, "No worker holds an identity of its own.");
  const ownerCredential = one("SELECT id FROM principal_credentials WHERE kind='owner_session' ORDER BY id LIMIT 1");
  const otherToken = observe(db => db.prepare("SELECT id FROM principal_credentials WHERE principal_id=? AND kind='agent_token' ORDER BY id LIMIT 1").get(otherAgentId))?.id;
  assert(disabledAgent && otherToken, "The fixture holds a disabled agent and another agent's token.");
  assert.equal(Boolean(ownerCredential), !fresh, "Only the upgraded lane holds a former owner session.");
  mark("token-refusals-recipient");
  for (const [accountId, expected, what] of [[MISSING_ACCOUNT, accountNotFound, "a missing account"], [OPERATOR, accountNotFound, "the reserved operator"],
    [humanId, invalidTokenRecipient, "a human"], [disabledAgent, accountDisabled, "a disabled agent"]]) {
    assert.deepEqual(await call("account.token_issue", { accountId }), { status: expected.error.status, body: expected }, `No token is issued to ${what}.`);
  }
  const revokeRefusals = [[MISSING_ACCOUNT, T0.id, "a missing account"], [agent.id, MISSING_TOKEN, "an unknown token"], [agent.id, otherToken, "another account's token"],
    [otherAgentId, T0.id, "the token under another account"], [humanId, ownerCredential ?? MISSING_TOKEN, "a human account"]];
  if (ownerCredential) revokeRefusals.push([agent.id, ownerCredential, "a former owner session"]);
  mark("token-refusals-revoke");
  for (const [accountId, tokenId, what] of revokeRefusals) {
    assert.deepEqual(await call("account.token_revoke", { accountId, tokenId }), { status: 404, body: tokenNotFound }, `token_not_found: ${what}`);
  }
  const future = new Date(Date.now() + 30 * 86_400_000).toISOString(), longest = "\u{1F511}".repeat(60);
  const issueInputs = [{ label: "" }, { label: "   " }, { label: "line\nbreak" }, { label: "bell\u0007" }, { label: `${longest}x` }, { label: 7 },
    { expiresAt: "2099-01-01T00:00:00Z" }, { expiresAt: "2099-01-01T00:00:00.000+00:00" }, { expiresAt: Date.now() + 60_000 },
    { expiresAt: new Date(Date.now() - 60_000).toISOString() }, { token: "chosen by the caller" }, { tokenId: MISSING_TOKEN }];
  const issueInputReasons = [];
  mark("token-refusals-input");
  for (const extra of issueInputs) issueInputReasons.push(assertInvalidTokenInput(await call("account.token_issue", { accountId: agent.id, ...extra }), `account.token_issue with ${Object.keys(extra)[0]}`));
  const revokeInputReasons = [];
  for (const input of [{ accountId: agent.id }, { accountId: agent.id, tokenId: "not-a-token" }, { accountId: agent.id, tokenId: UPPERCASE_TOKEN }, { accountId: agent.id, tokenId: T0.id, label: "x" }]) {
    revokeInputReasons.push(assertInvalidTokenInput(await call("account.token_revoke", input), `account.token_revoke ${Object.keys(input).join(",")}`));
  }
  // Agents never administer tokens, not even their own; a revoked credential authenticates no token operation anywhere.
  // On the worker listener an excluded operation is operation_not_found before any credential is read
  // (operations-http.ts: the path names no operation of that listener), for a revoked credential, an agent token
  // and no credential alike; the revoked credential itself is refused there as invalid_credential in better-auth mode.
  mark("token-refusals-agent-and-worker");
  const asAgent = bearerCall(T0.token), notServed = { status: 404, body: operationRefusal("operation_not_found", "not_found", 404, "none") };
  assert.deepEqual(await workerOperation(storedCredential, "session.describe"), denied, "A revoked credential does not authenticate on the worker listener.");
  for (const [id, input] of [["account.token_issue", { accountId: agent.id }], ["account.token_revoke", { accountId: agent.id, tokenId: T0.id }]]) {
    assert.deepEqual(await asAgent(id, input, `${issueKey}-agent`), { status: 403, body: mutationRefusal("human_only", "forbidden", 403) }, `An agent cannot call ${id}, even on its own account.`);
    const viaApi = await bearerCall(storedCredential)(id, input, `${issueKey}-worker`);
    assert.deepEqual([viaApi.status, viaApi.body.error.category, viaApi.body.error.effect], [401, "unauthenticated", null], `A revoked credential does not authenticate ${id} on the API.`);
    for (const secret of [storedCredential, T0.token, undefined]) {
      assert.deepEqual(await workerOperation(secret, id, input, { "Idempotency-Key": `${issueKey}-worker` }), notServed, `The worker listener never serves ${id}.`);
    }
  }
  mark("token-refusals-wrote-nothing");
  assert.deepEqual(tokenState(), before, "No refused token request wrote, retained or audited anything.");
  for (const key of [`${issueKey}-agent`, `${issueKey}-worker`]) assert.deepEqual(idempotencyRecords(key), [], "A refused request reserved no key.");
  assert.deepEqual(activeCredentials(agent.id), [T0.id]);
  mark("token-issue-replaces-connected");
  // 2. The fresh human admin issues a token with a key, while the old token's client is connected: the old token ends at once.
  const connected = await operationsClient("installed-token-replaced", T0.token);
  assert(!(await connected.callTool({ name: "session_describe", arguments: {} })).isError);
  const issueInput = { accountId: agent.id, label: ` ${longest} `, expiresAt: future };
  const first = await call("account.token_issue", issueInput, issueKey);
  assert.equal(first.status, 200, "The fresh human admin issues a token.");
  const lost = delivered(first.body, agent.id, future);
  // The answer is lost: the client never reads its token, and nothing below authenticates with it.
  await assert.rejects(connected.callTool({ name: "session_describe", arguments: {} }), "The replaced token's connected client loses its authority at once.");
  await closeClient(connected);
  await tokenRefused(T0.token, "the replaced token");
  mark("token-issue-replay-and-conflict");
  const replayed = await call("account.token_issue", issueInput, issueKey);
  assert.equal(replayed.status, 200); assertReceipt(replayed.body, lost, "The replay of the lost answer");
  assert.deepEqual(await call("account.token_issue", { ...issueInput, label: "Another label" }, issueKey), conflict, "Another payload under the key conflicts.");
  assert.deepEqual(activeCredentials(agent.id), [lost.id], "The issue replaced the one active token.");
  assert.deepEqual(await tokenSummaries(agent.id), byToken([tokenSummary(T0.id, "Agent token", "revoked"), tokenSummary(lost.id, longest, "active", future)]),
    "The label is trimmed, 120 UTF-16 units, and the expiry kept.");
  mark("token-repair-by-operator");
  // 3. The repair: a deliberate new issue under a new key, by the operator through the connected CLI.
  const rotateArgs = ["account", "token-issue", agent.id, "--label", "Operator rotation", "--idempotency-key", rotateKey];
  const rotation = await command(currentCli, rotateArgs);
  assert.equal(rotation.code, 0, "The operator issues a new token through the connected CLI.");
  const current = delivered(JSON.parse(rotation.stdout), agent.id);
  assert(!rotation.stderr.includes(current.token.slice(-64)), "The CLI writes the token to standard output only.");
  mark("token-repair-replays");
  const cliReplay = await command(currentCli, rotateArgs);
  assert.equal(cliReplay.code, 0); assertReceipt(JSON.parse(cliReplay.stdout), current, "The connected CLI's replay");
  assert(!cliReplay.stdout.includes(current.token.slice(-64)) && !cliReplay.stderr.includes(current.token.slice(-64)), "The CLI's replay prints no token.");
  const socketReplay = await socketOperation("account.token_issue", { accountId: agent.id, label: "Operator rotation" }, { "Idempotency-Key": rotateKey });
  assert.equal(socketReplay.status, 200); assertReceipt(socketReplay.body, current, "The socket's replay of the CLI's issue");
  assert.deepEqual(await socketOperation("account.token_issue", { accountId: agent.id, label: "Another rotation" }, { "Idempotency-Key": rotateKey }), conflict);
  await tokenRefused(lost.token, "the lost token, replaced by the new issue");
  const afterRotation = await call("account.token_issue", issueInput, issueKey);
  assert.equal(afterRotation.status, 200); assertReceipt(afterRotation.body, lost, "The first key's replay after the new issue");
  assert.deepEqual(await bearerCall(lost.token)("session.describe", {}), denied, "The replay never reactivates the lost token.");
  assert.deepEqual(activeCredentials(agent.id), [current.id]);
  assert.deepEqual(await tokenSummaries(agent.id), byToken([tokenSummary(T0.id, "Agent token", "revoked"), tokenSummary(lost.id, longest, "revoked", future),
    tokenSummary(current.id, "Operator rotation", "active")]));
  mark("token-new-authenticates");
  // 4. The new token authenticates; with a role again the same account replays its earlier write, and no replaced token does.
  const api = bearerCall(current.token), notFound = { status: 404, body: mutationRefusal("resource_not_found", "not_found", 404) };
  const described = await api("session.describe", {});
  assert.equal(described.status, 200); assert.deepEqual([described.body.actor, described.body.projects], [{ kind: "agent", accountId: agent.id }, []]);
  assert.deepEqual(await api("knowledge.create_thread", prior.input, prior.key), notFound, "Without a role the new token is denied the earlier write's replay.");
  mark("token-new-replays-earlier-write");
  const { revision } = await json(currentCli, ["role", "list", projectId]);
  const granted = await json(currentCli, ["role", "grant", projectId, agent.id, "operator", "--expected-revision", revision]);
  assert.deepEqual([granted.granted, granted.changed], [true, true]);
  assert.deepEqual(await api("knowledge.create_thread", prior.input, prior.key), prior.written, "The new token of the same account replays the earlier write unchanged.");
  const viaMcp = await mcpThreadCall(current.token, prior.input, prior.key);
  assert.equal(viaMcp.error, undefined); assert.deepEqual(viaMcp.result.structuredContent, prior.written.body, "MCP replays it too.");
  for (const replaced of [T0, lost]) assert.deepEqual(await bearerCall(replaced.token)("knowledge.create_thread", prior.input, prior.key), denied, "A replaced token is refused even with the role back.");
  const ungranted = await json(currentCli, ["role", "revoke", projectId, agent.id, "operator", "--expected-revision", granted.revision]);
  assert.deepEqual([ungranted.granted, ungranted.changed], [false, true]);
  assert.equal(threadsBy(agent.id), threads, "No second thread."); assert.deepEqual(idempotencyRecords(prior.key), prior.record, "The earlier write's record is unchanged.");
  mark("token-revoke-connected");
  // 5. The fresh human admin revokes the new token with a key, while its client is connected: every path ends at once.
  const live = await operationsClient("installed-token-revoked", current.token);
  assert(!(await live.callTool({ name: "session_describe", arguments: {} })).isError);
  const revokeInput = { accountId: agent.id, tokenId: current.id }, revoked = await call("account.token_revoke", revokeInput, revokeKey);
  assert.deepEqual(revoked, { status: 200, body: { accountId: agent.id, tokenId: current.id, changed: true } });
  await assert.rejects(live.callTool({ name: "session_describe", arguments: {} }), "The revoked token's connected client loses its authority at once.");
  await closeClient(live);
  await tokenRefused(current.token, "the revoked token");
  mark("token-revoke-replays");
  assert.deepEqual(await call("account.token_revoke", revokeInput, revokeKey), revoked, "The keyed revoke replays.");
  assert.deepEqual(await call("account.token_revoke", { ...revokeInput, tokenId: lost.id }, revokeKey), conflict, "Another token under the key conflicts.");
  assert.deepEqual(await call("account.token_revoke", revokeInput, `${revokeKey}-again`), { status: 200, body: { ...revoked.body, changed: false } }, "A redundant revoke changes nothing.");
  assert.deepEqual(await call("account.token_revoke", { accountId: agent.id, tokenId: lost.id }), { status: 200, body: { accountId: agent.id, tokenId: lost.id, changed: false } },
    "A replaced token is already revoked.");
  assert.deepEqual(activeCredentials(agent.id), [], "No active token remains.");
  assert.deepEqual((await tokenSummaries(agent.id)).map(entry => entry.status), ["revoked", "revoked", "revoked"]);
  mark("token-late-replays");
  // Late replays: each key answers its original result, the issues their receipts only; no token authenticates again.
  const lateIssue = await call("account.token_issue", issueInput, issueKey);
  assert.equal(lateIssue.status, 200); assertReceipt(lateIssue.body, lost, "The first key's replay after the revoke");
  const lateRotation = await command(currentCli, rotateArgs);
  assert.equal(lateRotation.code, 0); assertReceipt(JSON.parse(lateRotation.stdout), current, "The CLI key's replay after the revoke");
  for (const issued of [T0, lost, current]) assert.deepEqual(await bearerCall(issued.token)("session.describe", {}), denied, "No replay revives a token.");
  mark("token-audit");
  // 6. One audit row per change, records under their authors, nothing leaked, no use recorded, no history added.
  assert.deepEqual(tokenAudit(agent.id).slice(auditMark), [tokenIssued(cookie, lost.id, 1, future), tokenIssued(socket, current.id, 1), tokenRevoked(cookie, current.id)],
    "Each issue names its new token and counts the one token it replaced; replays, refusals and redundant revokes write no row.");
  mark("token-records");
  assert.deepEqual(accountRecords().filter(record => [issueKey, rotateKey, revokeKey, `${revokeKey}-again`].includes(record.key)), [
    { key: issueKey, principal: `account:${humanId}`, state: "completed" }, { key: revokeKey, principal: `account:${humanId}`, state: "completed" },
    { key: `${revokeKey}-again`, principal: `account:${humanId}`, state: "completed" }, { key: rotateKey, principal: OPERATOR, state: "completed" }]);
  mark("token-no-leak");
  await assertNoTokenLeak("token lifecycle");
  mark("token-no-use-or-history");
  for (const row of credentialUsage(agent.id)) {
    assert.equal(row.last_used_at, usage.find(entry => entry.id === row.id)?.last_used_at ?? null, "No operations-surface call recorded a credential use.");
  }
  assert.deepEqual(historyWatermark(), history, "The token lifecycle added no Knowledge history.");
  tokenEvidence.lifecycle = { account: "operator-created role agent", lane: fresh ? "fresh" : "upgraded",
    by: { issue: "human admin/provider_session (fresh login)", repair: "operator/local_socket (connected CLI)", revoke: "human admin/provider_session" },
    refusals: { issue: { missingAccount: "account_not_found", operator: "account_not_found", worker: "account_not_found", human: "invalid_token_recipient", disabled: "account_disabled",
      input: issueInputReasons }, revoke: { reason: "token_not_found", cases: revokeRefusals.map(entry => entry[2]), input: revokeInputReasons },
      agentCaller: "human_only", workerCredential: { api: "unauthenticated", workerListener: "invalid_credential (session.describe)" },
      workerListener: "operation_not_found before any credential (worker credential, agent token, none)", written: false },
    first: "receipt and token, once", lost: "discarded; the keyed replay is the receipt without the token", conflict: "idempotency_conflict",
    replaced: { connectedClient: "rejected", api: "invalid_credential", mcp: "invalid_credential", removedMcpAddress: 410, knowledge: "invalid_credential", earlierWriteReplay: "invalid_credential" },
    repair: { key: "new", replayed: ["cli", "socket"], lostTokenRefused: true, firstKeyReplay: "original receipt only; the lost token stays revoked" },
    newToken: { authenticates: true, earlierWriteWithoutRole: "resource_not_found", earlierWriteWithRole: "original thread over the API and MCP", replacedTokensWithRole: "invalid_credential" },
    revoke: { changed: true, connectedClient: "rejected", replayed: true, conflict: "idempotency_conflict", redundant: "changed false", replacedToken: "changed false" },
    lateReplays: "the original receipts only; no token authenticates", activeTokens: { atMost: 1, final: 0 }, label: "trimmed, 120 UTF-16 units", expiry: "kept",
    audit: ["account.token_issued (1 replaced)", "account.token_issued (1 replaced)", "account.token_revoked"], records: 4, threads: "unchanged", history: "unchanged",
    credentialUseRecorded: false };
}
/**
 * D3-1a on the private socket, raw and through the connected CLI (the reserved operator, by local_socket). Outside
 * better-auth mode every valid request is accounts_not_enabled, keyed or not, after the input refusal, and nothing is
 * written. In better-auth mode the operator creates a human with a key, the CLI and the raw socket replay it and another
 * payload conflicts; get and list agree on both paths; the keyed disable replays and a repeat changes nothing.
 */
async function accountsOverSocket(mode) {
  const before = accountState(), provider = providerState();
  if (mode !== "better-auth") {
    for (const id of ACCOUNT_OPERATIONS) {
      const input = accountInputs(MISSING_ACCOUNT)[id];
      assert.deepEqual(await socketOperation(id, input), { status: 503, body: accountsNotEnabled(id) }, `unix/${mode} ${id}`);
      if (isAccountMutation(id)) {
        assert.deepEqual(await socketOperation(id, input, { "Idempotency-Key": `installed-unix-account-${mode}` }), { status: 503, body: accountsNotEnabled(id) }, `unix/${mode} keyed ${id}`);
      }
    }
    for (const args of [["list"], ["get", MISSING_ACCOUNT], ["create", "agent"], ["disable", MISSING_ACCOUNT], ["token-issue", MISSING_ACCOUNT], ["token-revoke", MISSING_ACCOUNT, MISSING_TOKEN],
      ["create", "human", "--idempotency-key", `installed-cli-account-${mode}`], ["disable", MISSING_ACCOUNT, "--idempotency-key", `installed-cli-account-${mode}`],
      ["token-issue", MISSING_ACCOUNT, "--label", "Refused", "--idempotency-key", `installed-cli-account-${mode}`],
      ["token-revoke", MISSING_ACCOUNT, MISSING_TOKEN, "--idempotency-key", `installed-cli-account-${mode}`]]) {
      assert.deepEqual(await refusal(currentCli, ["account", ...args]), accountsNotEnabled(cliAccountOperation(args[0])), `cli-socket/${mode} account ${args.join(" ")}`);
    }
    // D3-1d: enrollment and recovery through the connected CLI, unkeyed and keyed, with valid protected input.
    for (const [args, body] of [...cliProviderMatrix(MISSING_ACCOUNT), ...cliProviderMatrix(MISSING_ACCOUNT, ["--idempotency-key", `installed-cli-account-${mode}`])]) {
      assert.deepEqual(await refusal(currentCli, ["account", ...args], {}, body), accountsNotEnabled(cliAccountOperation(args[0])), `cli-socket/${mode} account ${args.join(" ")}`);
    }
    // The input refusal precedes the mode gate on both paths.
    assert.deepEqual(await socketOperation("account.create", { kind: "robot" }), { status: 400, body: invalidAccountKind });
    assert.deepEqual(await refusal(currentCli, ["account", "create", "robot"]), invalidAccountKind);
    assert.deepEqual(await socketOperation("account.enroll", { ...accountInputs(MISSING_ACCOUNT)["account.enroll"], password: SHORT_PASSWORD }), { status: 400, body: invalidPassword });
    assert.deepEqual(await socketOperation("account.recover", { accountId: MISSING_ACCOUNT, newPassword: SHORT_PASSWORD }), { status: 400, body: invalidPassword });
    // The CLI sends neither a short password nor an object naming the account: the argument alone names it.
    assert.deepEqual(await refusal(currentCli, ["account", "recover", MISSING_ACCOUNT, "--input-stdin"], {}, { newPassword: SHORT_PASSWORD }), invalidProviderInput);
    assert.deepEqual(await refusal(currentCli, ["account", "enroll", MISSING_ACCOUNT, "--input-stdin"], {}, accountInputs(MISSING_ACCOUNT)["account.enroll"]), invalidProviderInput);
    assert.deepEqual(accountState(), before, `unix/${mode}: the refused account requests wrote nothing`);
    assert.deepEqual(providerState(), provider, `unix/${mode}: the refused enrollment and recovery requests wrote nothing`);
    accountEvidence.refusals.push({ surfaces: ["unix", "cli-socket"], mode, reason: "accounts_not_enabled", keyed: "accounts_not_enabled", inputFirst: "invalid_account_kind", written: false });
    providerEvidence.refusals.push({ surfaces: ["unix", "cli-socket"], mode, reason: "accounts_not_enabled", keyed: "accounts_not_enabled",
      inputFirst: { socket: "invalid_password", cli: "invalid_input (not sent)" }, written: false });
    return;
  }
  const key = "installed-unix-account-create", createArgs = ["account", "create", "human", "--idempotency-key", key];
  const created = await json(currentCli, createArgs), accountId = created.account.accountId;
  assert.deepEqual(created, { account: newAccount(accountId, "human") }, "The operator creates a human with no role, enrollment or token.");
  assert.deepEqual(await json(currentCli, createArgs), created, "The connected CLI replays its keyed create.");
  assert.deepEqual(await socketOperation("account.create", { kind: "human" }, { "Idempotency-Key": key }), { status: 200, body: created }, "The socket replays the CLI's keyed create.");
  const conflict = mutationRefusal("idempotency_conflict", "conflict", 409);
  assert.deepEqual(await socketOperation("account.create", { kind: "agent" }, { "Idempotency-Key": key }), { status: 409, body: conflict });
  assert.deepEqual(await refusal(currentCli, ["account", "create", "agent", "--idempotency-key", key]), conflict);
  const detail = await json(currentCli, ["account", "get", accountId]);
  assert.deepEqual(detail, { account: accountDetail(accountId, "human") });
  assert.deepEqual(await socketOperation("account.get", { accountId }), { status: 200, body: detail });
  assert.deepEqual(accountGrantRows(accountId), [], "An operator-created human holds no grant: no implicit admin.");
  assert.deepEqual(await refusal(currentCli, ["account", "get", MISSING_ACCOUNT]), operationRefusal("account_not_found", "not_found", 404, "none"));
  const listed = await json(currentCli, ["account", "list"]);
  assertAccountList("cli-socket/better-auth", listed);
  assert.deepEqual(await socketOperation("account.list", {}), { status: 200, body: listed }, "The socket lists what the CLI lists.");
  const disableKey = "installed-unix-account-disable", disableArgs = ["account", "disable", accountId, "--idempotency-key", disableKey];
  const disabled = await json(currentCli, disableArgs);
  assert.deepEqual(disabled, disabledResult(accountId, "human"));
  assert.deepEqual(await json(currentCli, disableArgs), disabled, "The connected CLI replays its keyed disable.");
  assert.deepEqual(await socketOperation("account.disable", { accountId }, { "Idempotency-Key": disableKey }), { status: 200, body: disabled });
  assert.deepEqual(await socketOperation("account.disable", { accountId }), { status: 200, body: disabledResult(accountId, "human", false) }, "A repeated disable changes nothing.");
  assert.deepEqual((await json(currentCli, ["account", "get", accountId])).account.status, "disabled");
  const socket = { actor: OPERATOR, method: "local_socket" };
  assert.deepEqual(accountAudit(accountId), createdThenDisabled("human", socket, socket), "One audit row per change, by the operator on the socket.");
  assert.deepEqual(accountRecords().filter(record => [key, disableKey].includes(record.key)),
    [{ key, principal: OPERATOR, state: "completed" }, { key: disableKey, principal: OPERATOR, state: "completed" }]);
  accountEvidence.operator.push({ surfaces: ["unix", "cli-socket"], mode, created: "human", replayed: true, conflict: "idempotency_conflict", disabled: true,
    repeatChanged: false, audit: "operator/local_socket", records: 2, implicitAdmin: false });
  /**
   * D3-1d on the private socket, raw and through the connected CLI, in better-auth: the target refusals before any
   * effect, keyed or not. No account (a missing ID, the reserved operator) is account_not_found; the disabled human is
   * account_disabled for enrollment and for recovery alike (a recovery never re-enables). Nothing is written, no key is
   * retained, and the disabled human stays unenrolled.
   */
  const targetProvider = providerState(), records = accountRecords();
  const targetKey = "installed-unix-provider-target";
  for (const [target, expected] of [[MISSING_ACCOUNT, accountNotFound], [OPERATOR, accountNotFound], [accountId, accountDisabled]]) {
    for (const id of ["account.enroll", "account.recover"]) {
      const input = accountInputs(target)[id];
      assert.deepEqual(await socketOperation(id, input), { status: expected.error.status, body: expected }, `unix/better-auth ${id} on ${target === accountId ? "a disabled human" : target}`);
      assert.deepEqual(await socketOperation(id, input, { "Idempotency-Key": targetKey }), { status: expected.error.status, body: expected }, `unix/better-auth keyed ${id}`);
    }
    for (const [args, body] of [...cliProviderMatrix(target), ...cliProviderMatrix(target, ["--idempotency-key", targetKey])]) {
      assert.deepEqual(await refusal(currentCli, ["account", ...args], {}, body), expected, `cli-socket/better-auth account ${args.slice(0, 1).join(" ")}`);
    }
  }
  assert.deepEqual(providerState(), targetProvider, "unix/better-auth: the refused enrollments and recoveries wrote nothing.");
  assert.deepEqual(accountRecords(), records, "unix/better-auth: a refusal before the commit point retains no key.");
  assert.equal((await json(currentCli, ["account", "get", accountId])).account.enrollment, "absent", "The disabled human was not enrolled.");
  providerEvidence.refusals.push({ surfaces: ["unix", "cli-socket"], mode, actor: "operator", targets: { missing: "account_not_found", operator: "account_not_found", disabledHuman: "account_disabled" },
    keyed: "same refusal, no record", written: false });
}
/**
 * D3-1a under the offline controller lock (the reserved operator, by local_lock). A keyed mutation is
 * idempotency_unavailable before the mode gate in every mode, and the input refusal precedes the gate. Outside
 * better-auth mode every valid request is accounts_not_enabled; in it the operator creates, reads, lists and disables
 * an agent without retaining a record.
 */
async function accountsOffline(mode) {
  const before = accountState(), provider = providerState();
  for (const [args, body] of [[["create", "agent"]], [["disable", MISSING_ACCOUNT]], ...cliProviderMatrix(MISSING_ACCOUNT), [["token-issue", MISSING_ACCOUNT]], [["token-revoke", MISSING_ACCOUNT, MISSING_TOKEN]]]) {
    const keyed = await command(currentCli, ["account", ...args, "--idempotency-key", `installed-offline-account-${mode}`], {}, body);
    assert.equal(keyed.code, 1); assert.equal(keyed.stdout, "");
    assert.equal(keyed.stderr, `${JSON.stringify(mutationRefusal("idempotency_unavailable", "unavailable", 503))}\n`, `cli-offline/${mode}: keyed account ${args[0]}`);
  }
  assert.deepEqual(await refusal(currentCli, ["account", "create", "robot"]), invalidAccountKind);
  // D3-1d: the CLI sends neither a short password nor an object naming the account, in every mode.
  assert.deepEqual(await refusal(currentCli, ["account", "recover", MISSING_ACCOUNT, "--input-stdin"], {}, { newPassword: SHORT_PASSWORD }), invalidProviderInput);
  assert.deepEqual(await refusal(currentCli, ["account", "enroll", MISSING_ACCOUNT, "--input-stdin"], {}, { ...providerBody(accountInputs(MISSING_ACCOUNT)["account.enroll"]), password: SHORT_PASSWORD }), invalidProviderInput);
  assert.deepEqual(await refusal(currentCli, ["account", "recover", MISSING_ACCOUNT, "--input-stdin"], {}, accountInputs(MISSING_ACCOUNT)["account.recover"]), invalidProviderInput);
  assert.deepEqual(providerState(), provider, `cli-offline/${mode}: the keyed and malformed enrollments and recoveries wrote nothing`);
  // D3-1c: the token input refusals precede the mode gate too (an empty label, a non-canonical expiry, a malformed token ID).
  for (const args of [["token-issue", MISSING_ACCOUNT, "--label", "  "], ["token-issue", MISSING_ACCOUNT, "--expires-at", "2099-01-01T00:00:00Z"], ["token-revoke", MISSING_ACCOUNT, "not-a-token"]]) {
    assertInvalidTokenInput({ status: 400, body: await refusal(currentCli, ["account", ...args]) }, `cli-offline/${mode} account ${args.join(" ")}`);
  }
  if (mode !== "better-auth") {
    for (const [args, body] of [[["list"]], [["get", MISSING_ACCOUNT]], [["create", "agent"]], [["disable", MISSING_ACCOUNT]], ...cliProviderMatrix(MISSING_ACCOUNT),
      [["token-issue", MISSING_ACCOUNT]], [["token-revoke", MISSING_ACCOUNT, MISSING_TOKEN]]]) {
      assert.deepEqual(await refusal(currentCli, ["account", ...args], {}, body), accountsNotEnabled(cliAccountOperation(args[0])), `cli-offline/${mode} account ${args[0]}`);
    }
    assert.deepEqual(accountState(), before, `cli-offline/${mode}: the refused account requests wrote nothing`);
    assert.deepEqual(providerState(), provider, `cli-offline/${mode}: the refused enrollment and recovery requests wrote nothing`);
    accountEvidence.refusals.push({ surfaces: ["cli-offline"], mode, reason: "accounts_not_enabled", keyed: "idempotency_unavailable", inputFirst: "invalid_account_kind", written: false });
    providerEvidence.refusals.push({ surfaces: ["cli-offline"], mode, reason: "accounts_not_enabled", keyed: "idempotency_unavailable", inputFirst: "invalid_input (not sent)", written: false });
    return;
  }
  assert.deepEqual(accountState(), before, "cli-offline/better-auth: the refused account requests wrote nothing");
  const created = await json(currentCli, ["account", "create", "agent"]), accountId = created.account.accountId;
  assert.deepEqual(created, { account: newAccount(accountId, "agent") });
  /**
   * D3-1d under the lock in better-auth: an agent is never enrolled or recovered (invalid_account_kind), and no account
   * (a missing ID, the reserved operator) is account_not_found, before the provider hashes anything. Nothing is written.
   */
  const unenrolled = providerState();
  for (const [target, expected] of [[accountId, invalidAccountKind], [MISSING_ACCOUNT, accountNotFound], [OPERATOR, accountNotFound]]) {
    for (const [args, body] of cliProviderMatrix(target)) {
      assert.deepEqual(await refusal(currentCli, ["account", ...args], {}, body), expected, `cli-offline/better-auth account ${args[0]} on ${target === accountId ? "an agent" : target}`);
    }
  }
  assert.deepEqual(providerState(), unenrolled, "cli-offline/better-auth: the refused enrollments and recoveries wrote nothing.");
  providerEvidence.refusals.push({ surfaces: ["cli-offline"], mode, actor: "operator", targets: { agent: "invalid_account_kind", missing: "account_not_found", operator: "account_not_found" },
    keyed: "idempotency_unavailable", written: false });
  assert.deepEqual(await json(currentCli, ["account", "get", accountId]), { account: accountDetail(accountId, "agent") });
  assertAccountList("cli-offline/better-auth", await json(currentCli, ["account", "list"]));
  assert.deepEqual(await refusal(currentCli, ["account", "get", MISSING_ACCOUNT]), operationRefusal("account_not_found", "not_found", 404, "none"));
  assert.deepEqual(await refusal(currentCli, ["account", "disable", MISSING_ACCOUNT]), mutationRefusal("account_not_found", "not_found", 404));
  // D3-1c under the lock: a missing account, the reserved operator (no account) and a token the account does not hold.
  const tokens = tokenState();
  assert.deepEqual(await refusal(currentCli, ["account", "token-issue", MISSING_ACCOUNT]), accountNotFound);
  assert.deepEqual(await refusal(currentCli, ["account", "token-issue", OPERATOR]), accountNotFound, "The reserved operator is no account.");
  assert.deepEqual(await refusal(currentCli, ["account", "token-revoke", MISSING_ACCOUNT, MISSING_TOKEN]), tokenNotFound);
  assert.deepEqual(await refusal(currentCli, ["account", "token-revoke", accountId, MISSING_TOKEN]), tokenNotFound);
  const expired = new Date(Date.now() - 60_000).toISOString();
  assert.equal(assertInvalidTokenInput({ status: 400, body: await refusal(currentCli, ["account", "token-issue", accountId, "--expires-at", expired]) }, "cli-offline/better-auth past expiry"),
    "invalid_token_expiry");
  assert.deepEqual(tokenState(), tokens, "The refused token requests wrote nothing.");
  const disabled = await json(currentCli, ["account", "disable", accountId]);
  assert.deepEqual(disabled, disabledResult(accountId, "agent"));
  assert.deepEqual(await json(currentCli, ["account", "disable", accountId]), disabledResult(accountId, "agent", false), "A repeated disable changes nothing.");
  const unchanged = tokenState();
  assert.deepEqual(await refusal(currentCli, ["account", "token-issue", accountId]), accountDisabled, "No token is issued to a disabled agent.");
  assert.deepEqual(tokenState(), unchanged, "The refused issue wrote nothing.");
  const lock = { actor: OPERATOR, method: "local_lock" };
  assert.deepEqual(accountAudit(accountId), createdThenDisabled("agent", lock, lock), "One audit row per change, by the operator under the lock.");
  assert.deepEqual(tokenAudit(accountId), [], "No refused token request is audited.");
  assert.equal(accountState().records, before.records, "Offline account writes retain no record.");
  accountEvidence.operator.push({ surfaces: ["cli-offline"], mode, created: "agent", disabled: true, repeatChanged: false, audit: "operator/local_lock", records: 0 });
  tokenEvidence.offline.push({ surface: "cli-offline", mode, keyed: "idempotency_unavailable", input: "invalid_request before the mode gate",
    refusals: { missingAccount: "account_not_found", operator: "account_not_found", unknownToken: "token_not_found", pastExpiry: "invalid_token_expiry", disabled: "account_disabled" }, written: false });
}
/**
 * S1-3 isolation from the fixture's own deadlines. An ordinary start deletes by time, each deletion in a fenced
 * transaction that advances the checkpoint: activation removes every coordination session past its deadline and every
 * close receipt past its retention, and the retention repair every expired idempotency record. The scenarios before
 * S1-3 leave unused sessions and receipts that fall due 120 s after their writes; one that falls due between the
 * control and the recovering restart lets that opening confirm the prepared E1 and then commit E2. The deadlines of
 * the stored rows, earliest first, read without the controller.
 */
const fencedDeadlines = () => observe(db => db.prepare(`SELECT deadline FROM (
  SELECT CASE WHEN closed_at IS NULL THEN expires_at ELSE retain_until END AS deadline FROM coordination_sessions
  UNION ALL SELECT expires_at FROM operation_idempotency WHERE expires_at IS NOT NULL) ORDER BY deadline`).all().map(row => row.deadline));
/** The longest deadline a session gets short of an idle extension: an unused session's first use or a close receipt. */
const IMMINENT_MS = Math.max(COORDINATION_MS.firstUse, COORDINATION_MS.receipt);
/** The readiness bound of start(): an opening begun earlier than this before the next deadline deletes nothing by time. */
const START_READINESS_MS = 20_000;
/**
 * Before the control's ordinary start, with no controller running (no row is written or used meanwhile): waits out
 * every stored deadline that falls within IMMINENT_MS of now, again until none does, and at most twice IMMINENT_MS in
 * all. Only the deadlines of real rows are waited for; one already passed is the control start's to delete. Returns
 * how many deadlines the first read found imminent.
 */
async function settleFencedDeadlines() {
  assert.equal(controller, undefined, "S1-3 isolation: no controller runs while the fixture deadlines settle.");
  const limit = Date.now() + 2 * IMMINENT_MS;
  let imminent;
  for (;;) {
    const now = Date.now(), due = fencedDeadlines().filter(deadline => deadline > now && deadline <= now + IMMINENT_MS);
    imminent ??= due.length;
    if (due.length === 0) return imminent;
    const last = due.at(-1);
    assert(last <= limit, "S1-3 isolation: the fixture deadlines settle within twice the first-use and receipt bound.");
    await new Promise(accept => setTimeout(accept, last - now + 1));
  }
}
/** No stored deadline has passed, and none falls due before an opening begun now is ready. */
function assertFencedDeadlinesClear(label) {
  const [next] = fencedDeadlines(), now = Date.now();
  assert(next === undefined || next > now + START_READINESS_MS,
    `${label}: no session, receipt or idempotency record of the fixture is due before ${START_READINESS_MS} ms from now (next in ${next - now} ms).`);
}
/**
 * S1-3 and S1-4 on the installed package, uninstrumented first. A control: a keyed thread write through the
 * private socket completes and advances the checkpoint; its replay answers the same, leaves the checkpoint,
 * the witness and the record as they were, and the witness stays confirmed. Then one installed flow: the same
 * kind of write in an installed controller started with the fault preload, whose TEMP trigger (this process
 * only, this key only) observes the completion of the idempotency record (`started` to `completed`) and
 * writes nothing, and whose publication of the confirmed witness fails once. Only the schema 55 fence
 * triggers on operation_idempotency make that completion a fenced transaction (S1-4), so the prepared E1 below
 * is the table's own coverage. The caller gets an uncertain answer (cleanup_unconfirmed, inspect_first); the
 * committed completion leaves a real prepared E1, and the latched owner refuses both the repair to `unknown`
 * and a second attempt. After a SIGKILL, inspection reports the prepared witness and publishes nothing; the
 * next ordinary start (uninstrumented) confirms exactly E1 with every credential and grant kept; the same key
 * and payload then replay the retained result without a second thread, another payload is refused by its
 * fingerprint and other callers are denied. Returns the keys for the quarantine check that follows.
 *
 * Isolation: before the control, the fixture's imminent deadlines are waited out and the control's ordinary start
 * deletes them; before the faulted start and before the recovering restart, no deadline may be due, so no opening of
 * the proof deletes a row by time and the restart's checkpoint is the prepared E1 alone.
 */
async function preparedRecoveryAcceptance({ agentToken }) {
  const projectId = firstProjectId();
  const threads = title => observe(db => db.prepare("SELECT id FROM knowledge_threads WHERE title=? ORDER BY id").all(title).map(row => row.id));
  const records = key => observe(db => db.prepare("SELECT state FROM operation_idempotency WHERE idempotency_key=?").all(key).map(row => row.state));
  const write = (body, key) => socketOperation("knowledge.create_thread", body, { "Idempotency-Key": key });
  const controlKey = `s1-3-control-${baseline}`, controlTitle = `S1-3 control thread ${baseline}`;
  await step("s1-3-uninstrumented-keyed-write-control", async () => {
    const key = controlKey, body = { projectId, title: controlTitle, body: "Uninstrumented control." };
    const imminent = await settleFencedDeadlines();
    await start();
    try {
      assertFencedDeadlinesClear("s1-3 control: the ordinary start deleted every elapsed deadline");
      const base = await witnessPayload(); assert.equal(base.state, "confirmed"); assert.equal(base.epoch, checkpointEpoch());
      const first = await write(body, key);
      assert.equal(first.status, 200); assert.equal(first.body.thread.title, body.title);
      assertThreadAuthor("s1-3 control unix", first.body.thread, OPERATOR, "local_socket");
      const written = await witnessPayload(), epoch = checkpointEpoch(), witnessBytes = await readFile(witnessFile()), record = idempotencyRecords(key);
      assert.notEqual(epoch, base.epoch, "The uninstrumented keyed write advanced the checkpoint.");
      assert.deepEqual({ state: written.state, epoch: written.epoch }, { state: "confirmed", epoch });
      assert.deepEqual(await write(body, key), first, "The uninstrumented keyed write replays its answer.");
      assert.equal(checkpointEpoch(), epoch, "The replay reads its record and leaves the checkpoint.");
      assert.deepEqual(await readFile(witnessFile()), witnessBytes, "The replay publishes no witness.");
      assert.deepEqual(idempotencyRecords(key), record, "The replay rewrites no record.");
      assert.deepEqual(threads(body.title), [first.body.thread.id]); assert.deepEqual(records(key), ["completed"]);
      assertThreadAuthor("s1-3 control unix replayed", first.body.thread, OPERATOR, "local_socket");
    } finally { await stop(); }
    assert.equal((await witnessPayload()).state, "confirmed", "An orderly stop leaves the confirmed witness.");
    fenceRecovery.control = { instrumented: false, status: 200, replayed: true, threads: 1, record: "completed", witness: "confirmed",
      writeAdvancedCheckpoint: true, replay: { checkpoint: "unchanged", witness: "unchanged", record: "unchanged" },
      author: { createdBy: OPERATOR, method: "local_socket", createdEntries: 1 } };
    fenceRecovery.isolation = { imminentDeadlinesWaited: imminent, deletedBy: "the control's ordinary start", dueInProof: 0 };
  });
  const key = `s1-3-lost-confirmation-${baseline}`, body = { projectId, title: `S1-3 uncertain thread ${baseline}`, body: "Committed while its confirmation was lost." };
  const evidence = join(root, "s1-3-lost-confirmation.jsonl"), fault = "lost-confirmation";
  // committedAuthor: the stored thread and its single created entry of the committed uncertain write (S2).
  let prepared, authority, retainedRecord, committedAuthor;
  await step("s1-3-lost-confirmation-leaves-prepared-e1-and-an-uncertain-answer", async () => {
    authority = authorityState();
    assertFencedDeadlinesClear("s1-3 lost confirmation: before the faulted start");
    await start(currentCli, currentRoot, { fault, idempotencyKey: key, evidence });
    const seeded = await witnessPayload(); assert.equal(seeded.state, "confirmed");
    const uncertain = await write(body, key);
    // The runner reports the lost acknowledgement of its completion as unavailable/finalization_unconfirmed when its
    // release decision can still read (operation-retention.fence.test.ts resolves the project in memory). Here the
    // release re-reads the project through the installed store, which the failed confirmation latched, so that read
    // fails first: unavailable/database_unavailable, classified with the observed effect (cleanup_unconfirmed) and hence
    // inspect_first. Either answer tells the caller that the effect may have happened and must be inspected first.
    assert.deepEqual(uncertain, { status: 503, body: { error: { category: "unavailable", status: 503, reason: "database_unavailable", retry: "inspect_first", effect: "cleanup_unconfirmed" } } },
      "The first answer is uncertain: the effect may have committed and must be inspected before a retry.");
    assert.deepEqual(await faultEvidence(evidence), [{ fault, trigger: "temp" }, { fault, armed: true }, { fault, publication: "confirmed", renamed: false }],
      "The TEMP trigger observed this key's completion once and the confirmation's publication failed once.");
    assert.deepEqual(authorityState(), authority, "The fixture wrote no settings row, credential or grant: only the table's own triggers fenced the completion.");
    prepared = await witnessPayload();
    assert.deepEqual({ format: prepared.format, purpose: prepared.purpose, state: prepared.state }, { format: 3, purpose: "ordinary", state: "prepared" });
    assert.deepEqual(witnessIdentity(prepared.base), witnessIdentity(seeded)); assert.notEqual(prepared.nextEpoch, prepared.base.epoch);
    assert.equal(checkpointEpoch(), prepared.nextEpoch, "The completion committed E1.");
    assert.deepEqual(records(key), ["completed"], "The completion committed and the latched fence refused its repair to unknown.");
    const [threadId, ...others] = threads(body.title); assert(threadId); assert.deepEqual(others, []);
    // S2: the committed effect behind the uncertain answer is the operator's, by local_socket, with one created entry.
    committedAuthor = [{ id: threadId, created_by: OPERATOR, operation: "created", principal_id: OPERATOR, authentication_method: "local_socket" }];
    assert.deepEqual(threadProvenance(body.title), committedAuthor, "The committed thread and its single created entry are the operator's.");
    const witnessBytes = await readFile(witnessFile());
    retainedRecord = idempotencyRecords(key);
    const latched = await write(body, key);
    // The latched owner cannot read the record either; the refusal says that the database is unavailable, before any effect.
    assert.deepEqual(latched, { status: 503, body: { error: { category: "unavailable", status: 503, reason: "database_unavailable", retry: "retry", effect: null } } },
      "The latched owner refuses the same request.");
    assert.deepEqual(threads(body.title), [threadId], "No second effect."); assert.deepEqual(records(key), ["completed"]);
    assert.deepEqual(threadProvenance(body.title), committedAuthor, "The latched retry added no thread or history entry.");
    assert.deepEqual(idempotencyRecords(key), retainedRecord, "The latched owner changed no record.");
    assert.deepEqual(await readFile(witnessFile()), witnessBytes, "The latched owner publishes nothing more.");
    await killController();
    fenceRecovery.lostConfirmation = { uncertain: uncertain.body.error, latchedRetry: { status: latched.status, error: latched.body.error ?? null },
      faultHits: 1, fencedBy: "schema 55 operation_idempotency triggers only (the fixture trigger writes nothing)", authorityUnchanged: true,
      witness: "prepared", checkpoint: "E1", record: "completed", repairToUnknown: "refused by the latch", threads: 1, ended: "SIGKILL",
      storedAuthor: { createdBy: OPERATOR, method: "local_socket", createdEntries: 1 } };
  });
  await step("s1-3-inspection-reports-prepared-and-publishes-nothing", async () => {
    const files = await sourceFiles();
    for (let attempt = 0; attempt < 2; attempt++) {
      const inspected = await json(currentCli, ["auth", "fence", "inspect"]);
      assert.deepEqual(classification(inspected), { phase: "prepared", reason: null, recovery: "automatic" });
      assert.equal(inspected.nextStep, "start the controller", "Automatic recovery is an ordinary start, never the quarantine of auth fence resume.");
    }
    assert.deepEqual(await sourceFiles(), files, "Inspection publishes and writes nothing.");
    fenceRecovery.inspection = { inspections: 2, phase: "prepared", recovery: "automatic", published: false };
  });
  await step("s1-3-restart-recovers-prepared-e1-and-replays-the-retained-result", async () => {
    assertFencedDeadlinesClear("s1-3 recovery: before the restart");
    await start();
    try {
      assert.deepEqual(await witnessPayload(), { ...prepared.base, epoch: prepared.nextEpoch, state: "confirmed", policy: prepared.policy, owner: prepared.owner },
        "The uninstrumented opening confirmed exactly the prepared E1.");
      assert.equal(checkpointEpoch(), prepared.nextEpoch);
      assert.deepEqual(authorityState(), authority, "Recovery keeps every principal, credential, grant and the authentication settings.");
      const operator = await socketOperation("session.describe", {}); assert.equal(operator.status, 200); assert.equal(operator.body.actor.kind, "operator");
      const agent = await fetch(endpoint + "/api/operations/session.describe", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${agentToken}` }, body: "{}" });
      assert.equal(agent.status, 200, "The agent credential issued before the fault still authenticates."); await agent.arrayBuffer();
      const [threadId] = threads(body.title);
      const replay = await write(body, key);
      assert.equal(replay.status, 200); assert.equal(replay.body.thread.id, threadId); assert.equal(replay.body.thread.title, body.title);
      // S2: the replayed answer names the stored author: the operator, by local_socket, with one created entry.
      assertThreadAuthor("s1-3 recovered replay unix", replay.body.thread, OPERATOR, "local_socket");
      assert.deepEqual(await write(body, key), replay, "The retained result replays again unchanged.");
      assert.deepEqual(threads(body.title), [threadId], "No second thread."); assert.deepEqual(records(key), ["completed"]);
      const conflict = await write({ ...body, body: "Another payload under the same key." }, key);
      assert.deepEqual(conflict, { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) }, "Another payload is refused by its fingerprint.");
      const api = async headers => { const reply = await fetch(endpoint + "/api/operations/knowledge.create_thread", { method: "POST",
        headers: { "Content-Type": "application/json", "Idempotency-Key": key, ...headers }, body: JSON.stringify(body) }); return { status: reply.status, body: await reply.json() }; };
      assert.deepEqual(await api({}), { status: 401, body: operationRefusal("credential_required") });
      assert.deepEqual(await api({ Authorization: `Bearer ${agentToken}` }), { status: 404, body: mutationRefusal("resource_not_found", "not_found", 404) });
      assert.deepEqual(threads(body.title), [threadId], "Denied callers wrote nothing.");
      assert.deepEqual(threadProvenance(body.title), committedAuthor, "Replays, the conflict and the denied callers added no thread or history entry.");
      assert.deepEqual(idempotencyRecords(key), retainedRecord, "Neither the recovery nor the replays rewrote the record or moved its expiry.");
    } finally { await stop(); }
    assert.equal(observe(db => db.prepare("SELECT count(*) n FROM sqlite_master WHERE name LIKE 'wtc_fixture%'").get().n), 0, "The fixture trigger was TEMP only.");
    assert.equal((await witnessPayload()).state, "confirmed");
    fenceRecovery.recovery = { opening: "uninstrumented ordinary start", confirmed: "prepared E1", authorityKept: true, replay: { status: 200, sameThread: true, threads: 1 },
      fingerprint: "idempotency_conflict", denied: ["credential_required", "resource_not_found"], recordUnchanged: true, persistentSchemaChange: false,
      replayAuthor: { createdBy: OPERATOR, method: "local_socket", storedAuthor: "equal", createdEntries: 1, duplicates: 0 } };
  });
  return { controlKey, controlTitle, key, body, threads };
}
/**
 * D2b-2 carryover (delivery plan, release blockers): an orderly owner shutdown between the content transaction of a
 * retained knowledge.create_thread and its completion, on the installed package. The controller runs with the trusted
 * fixture preload (fault "shutdown-after-content"): after the thread and its created history row commit, with no
 * transaction open on the owning connection and the key's record still `started`, it emits SIGTERM in-process to the
 * owner's own registered handler and writes nothing. The parent sends no signal; the controller must drain and exit 0
 * by itself. The stored outcome is one thread with one created entry by the operator, and a record that is `completed`
 * with the original result or is not, and then reads unknown after the restart. The same key and payload on an
 * uninstrumented restart replay the original result with the stored thread's identity, or answer outcome_unknown
 * without a second run; never a second thread, history entry or record. The S1-3 lost confirmation is a later window.
 */
async function shutdownBeforeCompletionAcceptance() {
  const projectId = firstProjectId();
  const key = `d2b-2-shutdown-${baseline}`, body = { projectId, title: `D2b-2 shutdown thread ${baseline}`, body: "Committed before an orderly owner shutdown." };
  const evidence = join(root, "d2b-2-shutdown.jsonl"), fault = "shutdown-after-content";
  const write = () => socketOperation("knowledge.create_thread", body, { "Idempotency-Key": key });
  const threads = () => observe(db => db.prepare("SELECT id FROM knowledge_threads WHERE title=? ORDER BY id").all(body.title).map(row => row.id));
  const counts = () => observe(db => ({ threads: db.prepare("SELECT count(*) n FROM knowledge_threads").get().n, records: db.prepare("SELECT count(*) n FROM operation_idempotency").get().n }));
  const storedThread = id => observe(db => { const row = db.prepare("SELECT * FROM knowledge_threads WHERE id=?").get(id);
    return { id: row.id, projectId: row.project_id, title: row.title, body: row.body, revision: row.revision, createdBy: row.created_by, createdAt: row.created_at, updatedAt: row.updated_at }; });
  let answer, stored, settled, authored;
  await step("d2b-2-orderly-shutdown-between-content-and-completion", async () => {
    assert.deepEqual(threads(), []); assert.deepEqual(idempotencyRecords(key), []);
    const authority = authorityState(), history = historyWatermark(), before = counts();
    await start(currentCli, currentRoot, { fault, idempotencyKey: key, title: body.title, evidence });
    const child = controller;
    answer = await write().then(reply => ({ reply }), error => ({ transport: typeof error?.code === "string" ? error.code : "failed" }));
    const lines = await faultEvidence(evidence);
    assert.equal(lines.length, 2, "One observation after the content COMMIT and one emitted SIGTERM.");
    const [{ sigterm, sigint, ...observed }, { sigterm: sigtermAfter, sigint: sigintAfter, ...emitted }] = lines;
    assert.deepEqual(observed, { fault, committed: true, record: ["started"], threads: 1, created: 1 },
      "The thread and its created entry had committed on the owning connection while the key's record was still started.");
    assert.deepEqual(emitted, { fault, emitted: "SIGTERM" });
    assert(Number.isInteger(sigterm) && sigterm >= 1 && Number.isInteger(sigint) && sigint >= 1, "The owner had registered its signal handlers.");
    assert.deepEqual({ sigterm: sigtermAfter, sigint: sigintAfter }, { sigterm: sigterm - 1, sigint: sigint - 1 },
      "The owner's once-registered handler ran and its shutdown removed both signal handlers before the effect phase returned.");
    await wait(() => child.exitCode !== null || child.signalCode !== null, 30_000);
    controller = undefined; children.delete(child);
    assert.deepEqual({ code: child.exitCode, signal: child.signalCode }, { code: 0, signal: null }, "The owner's own shutdown drained and exited cleanly; the parent sent no signal.");
    stored = threads(); assert.equal(stored.length, 1, "Exactly the committed thread.");
    authored = [{ id: stored[0], created_by: OPERATOR, operation: "created", principal_id: OPERATOR, authentication_method: "local_socket" }];
    assert.deepEqual(threadProvenance(body.title), authored, "The committed thread and its single created entry are the operator's, by local_socket.");
    assert.equal(counts().threads, before.threads + 1, "One thread in all."); assert.equal(historyWatermark().rows, history.rows + 1, "One history entry in all.");
    settled = idempotencyRecords(key); assert.equal(settled.length, 1, "One record for the key.");
    const [{ state, retained }] = settled;
    assert(["completed", "unknown", "started"].includes(state), "The record is final or left for the restart repair.");
    assert.equal(retained, state === "completed" ? 1 : 0, "Only a completed record retains a result.");
    if (answer.reply?.status === 200) {
      assert.equal(state, "completed", "A delivered success implies its completed record.");
      assert.deepEqual(answer.reply.body, { thread: storedThread(stored[0]) }, "The delivered result is the stored thread.");
    } else if (answer.reply) {
      assert(["committed", "cleanup_unconfirmed", "unknown"].includes(answer.reply.body?.error?.effect), "A refusal after the commit never says that nothing happened.");
    }
    assert.deepEqual(authorityState(), authority, "The fixture and the shutdown changed no settings row, principal, credential or grant.");
    assert.equal((await witnessPayload()).state, "confirmed", "The orderly shutdown left the confirmed witness.");
  });
  await step("d2b-2-restart-replays-the-original-result-or-unknown-without-a-second-run", async () => {
    await start();
    let recovered, replay;
    try {
      recovered = idempotencyRecords(key);
      if (settled[0].state === "completed") assert.deepEqual(recovered, settled, "The restart kept the completed record: attempt, times, expiry and result.");
      else assert.deepEqual(recovered.map(({ state, retained }) => ({ state, retained })), [{ state: "unknown", retained: 0 }], "The restart left the unfinished record unknown.");
      const history = historyWatermark(), before = counts();
      replay = await write();
      if (recovered[0].state === "completed") {
        assert.deepEqual(replay, { status: 200, body: { thread: storedThread(stored[0]) } }, "The replay is the original result with the stored thread's identity.");
        if (answer.reply?.status === 200) assert.deepEqual(replay, answer.reply, "The replay equals the answer delivered during the shutdown.");
      } else {
        assert.deepEqual(replay, { status: 409, body: mutationRefusal("previous_attempt_outcome_unknown", "outcome_unknown", 409, "inspect_first", "unknown") },
          "An unfinished record answers outcome_unknown and never runs again.");
      }
      assert.deepEqual(await write(), replay, "The answer repeats unchanged.");
      assert.deepEqual(threads(), stored, "No second thread."); assert.deepEqual(threadProvenance(body.title), authored, "No new history entry or author.");
      assert.deepEqual(counts(), before, "No thread or record anywhere."); assert.deepEqual(historyWatermark(), history, "No history anywhere.");
      assert.deepEqual(idempotencyRecords(key), recovered, "The replays rewrote no record.");
    } finally { await stop(); }
    const delivered = answer.reply ? { status: answer.reply.status, error: answer.reply.body?.error ?? null } : { transport: answer.transport };
    fenceRecovery.shutdownBeforeCompletion = { window: "thread and history committed, record started, completion not run", signal: "SIGTERM to the owner's registered handler, in-process",
      parentSignal: false, exit: 0, delivered, recordAtExit: settled[0].state, recordAfterRestart: recovered[0].state,
      replay: { status: replay.status, error: replay.body.error ?? null, sameThread: replay.status === 200 }, threads: 1, createdEntries: 1, duplicates: 0,
      author: { createdBy: OPERATOR, method: "local_socket" }, witness: "confirmed" };
  });
}
/**
 * S1-3: a SIGKILL of the installed offline CLI, preloaded with the fault, while it runs the token command:
 * right after the rename that publishes its first announced witness, before that directory's fsync. Which
 * statement the command had reached is not inferred; the database proves that nothing committed. The witness
 * stays announced over E0 (the checkpoint and the settings row are unchanged); every ordinary opening refuses
 * it, inspection publishes nothing, and only the explicit resume and upgrade recover. Run last: the resume
 * quarantines authority.
 */
async function interruptedWriteAcceptance({ maintenanceBackups }) {
  const settings = () => observe(db => db.prepare("SELECT value_json, updated_at FROM controller_settings WHERE key='authentication'").get());
  let announced, tokenCommandName, mode;
  await step("s1-3-interrupted-write-leaves-announced-e0", async () => {
    // The configured mode stays as the lane left it (token mode needs an installation token, which a quarantine may have
    // removed); the interrupted write is the installation token's own: rotate it when it exists, otherwise generate the first.
    const status = await json(currentCli, ["auth", "status"]); mode = status.configuredMode;
    const tokenCommand = ["auth", "token", status.token === null ? "generate" : "rotate"];
    const base = await witnessPayload(), before = settings(), evidence = join(root, "s1-3-interruption.jsonl"), fault = "kill-after-announcement";
    assert.equal(base.state, "confirmed"); assert.equal(checkpointEpoch(), base.epoch);
    const killed = await faultedCommand({ fault, evidence }, tokenCommand);
    assert.deepEqual({ code: killed.code, signal: killed.signal }, { code: null, signal: "SIGKILL" }); assert.equal(killed.stdout, "", "The killed token write released no token.");
    assert.deepEqual(await faultEvidence(evidence), [{ fault, publication: "announced", renamed: true }]);
    announced = await witnessPayload();
    assert.deepEqual({ format: announced.format, purpose: announced.purpose, state: announced.state }, { format: 3, purpose: "ordinary", state: "announced" });
    assert.deepEqual(announced.base, base, "The announcement names the confirmed E0."); assert.notEqual(announced.nextEpoch, base.epoch);
    tokenCommandName = tokenCommand.join(" ");
    assert.equal(checkpointEpoch(), base.epoch, "The database stayed at E0."); assert.deepEqual(settings(), before, "The interrupted token write did not commit.");
  });
  await step("s1-3-announced-e0-refused-and-inspection-publishes-nothing", async () => {
    const files = await sourceFiles(), port = await freePort();
    for (const args of [["auth", "status"], ["start", "--service-mode", "--no-open", "--host", "127.0.0.1", "--port", String(port), "--mcp-port", String(await freePort())]]) {
      await fenceRefusal(currentCli, args, "security_fence_recovery_required");
    }
    assert.equal(await accepting(port), false, "A refused start opens no listener.");
    for (let attempt = 0; attempt < 2; attempt++) {
      const inspected = await json(currentCli, ["auth", "fence", "inspect"]);
      assert.equal(inspected.code, "security_fence_recovery_required");
      assert.deepEqual(classification(inspected), { phase: "announced", reason: "unprepared", recovery: "explicit" });
    }
    assert.deepEqual(await sourceFiles(), files, "Refused openings and inspections leave the database, WAL and witness as they were.");
  });
  await step("s1-3-announced-e0-explicit-recovery", async () => {
    const inspected = await json(currentCli, ["auth", "fence", "inspect"]);
    const resumed = await json(currentCli, ["auth", "fence", "resume", "--expect", inspected.preflight, "--mode", mode]);
    assert.equal(resumed.nextStep, "upgrade inspect");
    assert.deepEqual(await refusal(currentCli, ["auth", "status"]), UPGRADE_REQUIRED);
    const upgrade = await json(currentCli, ["upgrade", "inspect", ...await decisionsArgs()]);
    assert.equal(upgrade.state, "upgrade_needed"); assert.equal(upgrade.marker, "pending");
    if (repositories.upgradeLinks) assertLinkedReview(upgrade);
    // S2: the resume keeps the reserved author, so the repeated upgrade finds it present and creates none.
    assertOperatorReview("interrupted-write resume", upgrade, "present");
    const applied = await json(currentCli, ["upgrade", "apply", "--expect", upgrade.planHash, "--backup-dir", maintenanceBackups]);
    assert.equal(applied.state, "current");
    assertReservedOperator("interrupted-write resume and upgrade");
    const confirmed = await witnessPayload(); assert.equal(confirmed.state, "confirmed"); assert.equal(confirmed.epoch, checkpointEpoch());
    assert.equal((await json(currentCli, ["auth", "status"])).configuredMode, mode, "The explicit recovery keeps the configured mode.");
    assert.equal(observe(db => db.prepare("SELECT count(*) n FROM principal_credentials WHERE status='active'").get().n), 0, "The resume quarantined every credential.");
    fenceRecovery.interrupted = { command: tokenCommandName, ended: "SIGKILL after the announcement", witness: "announced", checkpoint: "E0", committed: false,
      refusals: ["auth status", "start"], inspections: 2, published: false, recovery: `auth fence resume --mode ${mode}, upgrade inspect, upgrade apply`, operatorPrincipal: "present" };
  });
}
/**
 * D3-10b: one Knowledge project as a directory on this host, between two installations of the installed package. The
 * running controller exports it through the private socket; an empty installation creates it offline, and a second
 * import adds nothing. The operator is the only author, and every installation has that principal. A tampered bundle
 * and one with a project ID outside the grammar leave the second installation as it was.
 */
async function projectTransfersInstalled() {
  const knowledgeWrite = async (operation, value) => (await json(currentCli, ["knowledge", operation, "--json", JSON.stringify(value)])).value;
  const transferTables = ["knowledge_projects", "knowledge_threads", "knowledge_replies", "knowledge_tasks", "knowledge_memories", "knowledge_relations",
    "knowledge_attachments", "knowledge_import_sources", "knowledge_history", "controller_audit_events"];
  const written = () => observe(db => transferTables.map(table => [table, db.prepare(`SELECT count(*) n FROM ${table}`).get().n]));
  const directory = join(root, "transfer-bundle"), bytes = Buffer.from("Bytes of the installed project transfer.\n", "utf8"), sha256 = digest(bytes);
  let projectId, taskId, exported;
  await start();
  try {
    projectId = (await json(currentCli, ["projects", "create", "--name", "Installed transfer"])).project.projectId;
    const task = await knowledgeWrite("create_task", { projectId, title: "Transferred task", description: "Written before the export." }); taskId = task.id;
    const memory = await knowledgeWrite("create_memory", { projectId, title: "Transferred memory", body: "Written before the export.", category: "decision", tags: ["installed"],
      legacyId: null, sources: [{ kind: "task", id: taskId, revision: task.revision }] });
    await knowledgeWrite("approve_memory", { projectId, memoryId: memory.id, expectedRevision: memory.revision });
    await knowledgeWrite("create_attachment", { projectId, recordKind: "task", recordId: taskId, filename: "transfer.txt", mediaType: "text/plain", dataBase64: bytes.toString("base64"), sha256 });
    const args = ["transfer", "export", projectId, directory, "--idempotency-key", "installed-transfer-export"];
    exported = await json(currentCli, args);
    assert.deepEqual(await json(currentCli, args), exported, "The keyed export replays and leaves its directory alone.");
    assert.deepEqual(await refusal(currentCli, ["transfer", "export", projectId, directory]), mutationRefusal("export_destination_exists", "conflict", 409), "An export never replaces a directory.");
  } finally { await stop(); }
  assert.deepEqual(Object.keys(exported).sort(), ["bytes", "counts", "format", "projectId"]); assert.equal(exported.projectId, projectId);
  assert.deepEqual([exported.counts.tasks, exported.counts.memories, exported.counts.attachments, exported.counts.threads], [1, 1, 1, 0]);
  assert.deepEqual((await readdir(directory)).sort(), ["attachments", "manifest.json", "project.json"]);
  assert.equal((await lstat(directory)).mode & 0o777, 0o700, "The bundle's directory is private.");
  for (const file of ["manifest.json", "project.json", `attachments/${sha256.slice(0, 2)}/${sha256}`]) assert.equal((await lstat(join(directory, file))).mode & 0o777, 0o600, "The bundle's files are private.");

  const tampered = join(root, "transfer-tampered"), badId = join(root, "transfer-bad-id");
  for (const copy of [tampered, badId]) await cp(directory, copy, { recursive: true });
  await writeFile(join(tampered, "attachments", sha256.slice(0, 2), sha256), Buffer.alloc(bytes.length, 1));
  // Size and digest stay right, so only the ID is wrong.
  const invalidId = "-" + projectId.slice(1), data = (await readFile(join(badId, "project.json"), "utf8")).replaceAll(projectId, invalidId);
  await writeFile(join(badId, "project.json"), data);
  const manifest = JSON.parse(await readFile(join(badId, "manifest.json"), "utf8"));
  await writeFile(join(badId, "manifest.json"), JSON.stringify({ ...manifest, projectId: invalidId, data: { ...manifest.data, size: Buffer.byteLength(data), sha256: digest(data) } }));

  const originalArgs = directoryArgs;
  directoryArgs = ["--data-dir", join(root, "transfer-data"), "--state-dir", join(root, "transfer-state")];
  await mkdir(directoryArgs[1], { mode: 0o700 }); await mkdir(directoryArgs[3], { mode: 0o700 });
  try {
    // The first command of the empty installation initializes its database.
    await json(currentCli, ["auth", "token", "generate"]);
    const empty = written();
    assert.deepEqual(await refusal(currentCli, ["transfer", "create", tampered]), mutationRefusal("bundle_integrity", "invalid_request", 400), "A changed attachment is refused.");
    assert.deepEqual(await refusal(currentCli, ["transfer", "create", badId]), mutationRefusal("bundle_invalid", "invalid_request", 400), "A project ID outside the grammar is refused.");
    assert.deepEqual(await refusal(currentCli, ["transfer", "create", directory, "--idempotency-key", "installed-transfer-offline"]),
      mutationRefusal("idempotency_unavailable", "unavailable", 503), "An offline write has no retention.");
    assert.deepEqual(written(), empty, "The refused imports wrote nothing.");
    assert.deepEqual(await json(currentCli, ["transfer", "create", directory]), exported, "The created project holds what the export counted.");
    const created = written();
    const again = await json(currentCli, ["transfer", "import", projectId, directory]);
    assert(Object.values(again.added).every(count => count === 0), "A second import adds nothing.");
    assert.deepEqual([again.present.tasks, again.present.memories, again.present.attachments], [1, 1, 1], "It finds every record already there.");
    assert.deepEqual(await refusal(currentCli, ["transfer", "create", directory]), mutationRefusal("project_exists", "conflict", 409), "A project is created once.");
    assert.deepEqual(await refusal(currentCli, ["transfer", "import", projectId, tampered]), mutationRefusal("bundle_integrity", "invalid_request", 400));
    assert.deepEqual(written(), created, "The second import and the refusals wrote nothing.");
    assert.equal((await json(currentCli, ["knowledge", "task", "--json", JSON.stringify({ projectId, taskId })])).title, "Transferred task");
    assert.deepEqual(ownerLocks(), [false, false], "The offline transfers left no lock.");
  } finally { directoryArgs = originalArgs; }
  return { operations: TRANSFER_OPERATIONS, export: "cli-socket/token, keyed and replayed", create: "cli-offline in an empty installation", import: "cli-offline, every record already present",
    refusals: ["export_destination_exists", "bundle_integrity", "bundle_invalid", "idempotency_unavailable", "project_exists"] };
}
/**
 * D3-3b on the installed package, self-contained on two synthetic repositories and two projects of its own: the six
 * project and registration mutations on every surface that serves them (the offline and connected CLI, the private
 * socket, the API and /mcp/operations; the worker listener refuses them in operationWorker). Entered and left with the
 * controller stopped and token mode configured; no storage scan runs in it, so none holds a registration.
 *
 * - Offline (operator/local_lock): `projects create` with a repository and no port (one is chosen from 3000 to 3999);
 *   a keyed offline write is idempotency_unavailable and writes nothing; the removed `project add` and `project remove`
 *   name their replacements.
 * - Token mode, the installation: a keyed bare project.create over the API, replayed by the API and MCP, and the same
 *   key for another input is idempotency_conflict; registration.attach over MCP, keyed, replayed by MCP and the API,
 *   and an unkeyed repeat is repository_registered with nothing written; an unknown field is invalid_input; the
 *   retired POST and DELETE /api/projects are the fixed 404 and leave the registration; an account token is
 *   credential_not_accepted_here and reserves nothing.
 * - The operator over the connected CLI: a keyed archive replayed by the CLI and the raw socket, a stale restore
 *   (revision_conflict), then the installation's restore over MCP.
 * - registration.move over the API with the mapping version project.status names: a stale version is
 *   mapping_version_conflict and a move into the registration's own project same_project, both writing nothing; the
 *   keyed move replays on the API and MCP, and its old version is stale afterwards.
 * - registration.detach over MCP, keyed and replayed: the project remains, active at its revision, with its history;
 *   the CLI detaches the other registration, so the step leaves two active projects and no registration of its own.
 * - Better-auth, the zero-role agent over the API and MCP, keyed and not: project.create is permission_denied, and
 *   every other mutation answers a hidden project or registration exactly like a missing one; nothing is reserved or written.
 * Every write's audit row (author, registration) and every status change's history entry (author, method) is checked.
 */
async function projectMutationsInstalled({ installationToken, agentToken }) {
  const gitEnv = { ...env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@invalid.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@invalid.test" };
  const make = async name => {
    const directory = join(root, name); await mkdir(directory);
    for (const args of [["init", "-q", "-b", "main"], ["commit", "-q", "--allow-empty", "-m", "mutation fixture"]]) await bounded("git", args, { cwd: directory, env: gitEnv });
    return realpath(directory);
  };
  const sourceRepository = await make("mutation-source"), attachedRepository = await make("mutation-attached");
  const api = bearerCall(installationToken);
  const rpc = async (name, args, secret = installationToken, id = 71) => {
    const reply = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${secret}` }, body: JSON.stringify({ jsonrpc: "2.0", id, method: "tools/call", params: { name, arguments: args } }) });
    assert.equal(reply.status, 200, `tools/call ${name} is answered over HTTP 200`);
    return reply.json();
  };
  const released = (reply, label) => {
    assert.equal(reply.error, undefined, `${label}: no JSON-RPC error`); assert.notEqual(reply.result?.isError, true, `${label}: no tool error`);
    return reply.result.structuredContent;
  };
  const ok = (reply, label) => { assert.equal(reply.status, 200, label); return reply.body; };
  const unchanged = async (label, refused) => { const before = projectMutationState(); await refused(); assert.deepEqual(projectMutationState(), before, `${label}: nothing was written`); };
  const completed = key => idempotencyRecords(key).map(row => [row.state, row.retained]);
  const tokenMethod = installationMethod("token"), installer = "installation";
  const evidence = { offline: null, network: [], agent: null };
  assert.equal((await json(currentCli, ["auth", "status"])).configuredMode, "token", "The step starts in token mode.");

  // 1. Offline, the operator under the controller lock.
  await unchanged("cli-offline keyed", async () => {
    const keyed = await command(currentCli, ["projects", "create", "--name", "Mutation offline keyed", "--idempotency-key", "installed-project-offline"]);
    assert.equal(keyed.code, 1); assert.equal(keyed.stdout, "");
    assert.deepEqual(JSON.parse(keyed.stderr.trim().split("\n").at(-1)), mutationRefusal("idempotency_unavailable", "unavailable", 503), "An offline write has no retention.");
  });
  const offline = await json(currentCli, ["projects", "create", "--name", "Mutation source", "--repository", sourceRepository, "--preset", "none"]);
  const moved = projectWithRegistration(offline, "Mutation source"), source = offline.project.projectId;
  assert(offline.registration.port >= 3000 && offline.registration.port <= 3999, "A registration without a port gets the first free one from 3000 to 3999.");
  assert.deepEqual(mutationAudit(source), [{ event: "project.created", actor: OPERATOR, registration: moved }], "One project.created by the operator, with its registration.");
  await unchanged("removed project commands", async () => {
    for (const [args, message] of [[["project", "add", "--name", "Removed add", "--repository", attachedRepository], "project add was removed. Use: projects create --name NAME --repository PATH, or projects attach PROJECT_ID --name NAME --repository PATH"],
      [["project", "remove", moved], "project remove was removed. Use: projects detach REGISTRATION_ID --expected-mapping-version N"]]) {
      const removed = await command(currentCli, args);
      assert.equal(removed.code, 1, `${args.slice(0, 2).join(" ")} is removed`); assert.equal(removed.stdout, "");
      assert.equal(removed.stderr.trim().split("\n").at(-1), message, `${args.slice(0, 2).join(" ")} names its replacement`);
    }
  });
  evidence.offline = { actor: "operator/local_lock", create: "project with registration, port chosen from 3000 to 3999", keyed: "idempotency_unavailable",
    removedCommands: ["project add", "project remove"], written: "the created project only" };

  await start();
  try {
    // 2. project.create over the API, keyed; replayed by the API and MCP; the key under another input conflicts.
    const createKey = "installed-project-create", createInput = { name: "Mutation destination" };
    const created = ok(await api("project.create", createInput, createKey), "api project.create");
    const destination = created.project.projectId;
    assert.deepEqual(created, { project: { projectId: destination, name: "Mutation destination", status: "active", revision: 1 }, registration: null });
    assert.deepEqual(await api("project.create", createInput, createKey), { status: 200, body: created }, "The API replays the keyed create.");
    assert.deepEqual(released(await rpc("project_create", { ...createInput, idempotencyKey: createKey }), "mcp project_create replay"), created, "MCP replays the API's keyed create.");
    await unchanged("idempotency conflict", async () => {
      assert.deepEqual(await api("project.create", { name: "Another destination" }, createKey), { status: 409, body: mutationRefusal("idempotency_conflict", "conflict", 409) });
    });
    assert.deepEqual(completed(createKey), [["completed", 1]], "One retained record of the create.");
    assert.deepEqual(mutationAudit(destination), [{ event: "project.created", actor: installer, registration: null }], "One project.created by the installation.");
    const createdHistory = projectHistory(destination);
    await unchanged("invalid input", async () => {
      assert.deepEqual(await api("project.create", { name: "Unknown field", unexpected: true }), { status: 400, body: mutationRefusal("invalid_input", "invalid_request", 400) });
      assert.deepEqual(await api("registration.detach", { registrationId: moved }), { status: 400, body: mutationRefusal("invalid_input", "invalid_request", 400) }, "A detach needs its mapping version.");
    });
    await unchanged("account token in token mode", async () => {
      assert.deepEqual(await bearerCall(agentToken)("project.create", { name: "Refused account token" }, "installed-project-account-token"),
        { status: 401, body: operationRefusal("credential_not_accepted_here") });
      assert.deepEqual(idempotencyRecords("installed-project-account-token"), []);
    });
    evidence.network.push({ surface: "api-bearer", mode: "token", operation: "project.create", keyed: true, replayed: ["api", "mcp"], conflict: "idempotency_conflict",
      invalid: "invalid_input", accountToken: "credential_not_accepted_here", author: "installation/installation_token" });

    // 3. registration.attach over MCP, keyed; replayed by MCP and the API; an unkeyed repeat is repository_registered.
    const attachKey = "installed-registration-attach", port = await freePort();
    const attachInput = { projectId: destination, name: "Mutation attached", repositoryPath: attachedRepository, port, launchPreset: "none" };
    const attached = released(await rpc("registration_attach", { ...attachInput, idempotencyKey: attachKey }), "mcp registration_attach");
    assert.deepEqual(Object.keys(attached), ["registration"]);
    const detached = attached.registration.registrationId;
    assert.deepEqual(attached.registration, { registrationId: detached, projectId: destination, name: "Mutation attached", port, mappingVersion: attached.registration.mappingVersion });
    assert(Number.isSafeInteger(attached.registration.mappingVersion) && attached.registration.mappingVersion > 0);
    assert.notEqual(detached, destination, "The registration ID is not the project's.");
    assert.deepEqual(released(await rpc("registration_attach", { ...attachInput, idempotencyKey: attachKey }), "mcp attach replay"), attached, "MCP replays the keyed attach.");
    assert.deepEqual(await api("registration.attach", attachInput, attachKey), { status: 200, body: attached }, "The API replays the MCP's keyed attach.");
    await unchanged("unkeyed repeat", async () => {
      const { port: _, ...unported } = attachInput;
      assert.deepEqual(await api("registration.attach", unported), { status: 409, body: mutationRefusal("repository_registered", "conflict", 409) },
        "Without a key, a repeat of the attach is refused as a registered repository.");
    });
    assert.deepEqual(completed(attachKey), [["completed", 1]]);
    assert.deepEqual(mutationAudit(detached), [{ event: "registration.attached", actor: installer, registration: detached }], "One registration.attached by the installation.");
    // The retired legacy routes: the fixed 404, and the registration they named stays.
    await unchanged("retired project routes", async () => {
      const call = plainRouteCall(installationToken);
      for (const [path, method, body] of [[`/api/projects/${detached}`, "DELETE"],
        ["/api/projects", "POST", { name: "Retired route", repositoryPath: sourceRepository, port: await freePort(), launchPreset: "none" }]]) {
        const reply = await call(path, method, body);
        assert.deepEqual([reply.status, JSON.parse(reply.text)], [404, UNKNOWN_API_PATH], `${method} on a retired project route is the fixed 404`);
      }
    });
    evidence.network.push({ surface: "mcp", mode: "token", operation: "registration.attach", keyed: true, replayed: ["mcp", "api"], unkeyedRepeat: "repository_registered",
      retiredRoutes: ["DELETE /api/projects/<registration>", "POST /api/projects"], author: "installation/installation_token" });

    // 4. The operator archives over the connected CLI, keyed; the CLI and the raw socket replay; a stale restore conflicts.
    const archiveKey = "installed-project-archive", archiveArgs = ["projects", "archive", destination, "--expected-revision", "1", "--idempotency-key", archiveKey];
    const archived = await json(currentCli, archiveArgs);
    assert.deepEqual(archived, { project: { projectId: destination, name: "Mutation destination", status: "archived", revision: 2 } });
    assert.deepEqual(await json(currentCli, archiveArgs), archived, "The CLI replays the keyed archive.");
    assert.deepEqual(await socketOperation("project.archive", { projectId: destination, expectedRevision: 1 }, { "Idempotency-Key": archiveKey }), { status: 200, body: archived },
      "The raw socket replays the CLI's keyed archive.");
    await unchanged("stale restore", async () => {
      assert.deepEqual(await refusal(currentCli, ["projects", "restore", destination, "--expected-revision", "1"]), mutationRefusal("revision_conflict", "conflict", 409));
      assert.deepEqual(mcpError(await rpc("project_restore", { projectId: destination, expectedRevision: 1 })), mutationRefusal("revision_conflict", "conflict", 409));
      assert.deepEqual(await api("project.archive", { projectId: destination, expectedRevision: 2 }), { status: 409, body: mutationRefusal("project_already_archived", "conflict", 409) });
    });
    const restored = released(await rpc("project_restore", { projectId: destination, expectedRevision: 2 }), "mcp project_restore");
    assert.deepEqual(restored, { project: { projectId: destination, name: "Mutation destination", status: "active", revision: 3 } });
    assert.deepEqual(completed(archiveKey), [["completed", 1]]);
    assert.deepEqual(projectHistory(destination), [...createdHistory, { operation: "archived", principal: OPERATOR, method: "local_socket" },
      { operation: "updated", principal: installer, method: tokenMethod }], "One history entry per status change, with its author and method.");
    evidence.network.push({ surface: "cli-socket", mode: "token", operation: "project.archive", keyed: true, replayed: ["cli", "unix"], staleRestore: "revision_conflict (cli, mcp)",
      archivedAgain: "project_already_archived", author: "operator/local_socket" });
    evidence.network.push({ surface: "mcp", mode: "token", operation: "project.restore", keyed: false, author: "installation/installation_token" });

    // 5. registration.move over the API with the mapping version project.status names.
    const statusOf = async projectId => ok(await api("project.status", { projectId }), `project.status ${projectId === source ? "source" : "destination"}`);
    const before = (await statusOf(source)).registrations;
    assert.deepEqual(before.map(entry => entry.registrationId), [moved], "The source project holds its one registration.");
    const version = before[0].mappingVersion;
    assert(Number.isSafeInteger(version) && version > 0, "project.status names the stamped mapping version.");
    await unchanged("stale mapping and own project", async () => {
      assert.deepEqual(await api("registration.move", { registrationId: moved, expectedMappingVersion: version + 1, destinationProjectId: destination }),
        { status: 409, body: mutationRefusal("mapping_version_conflict", "conflict", 409) }, "A changed mapping version is refused.");
      assert.deepEqual(await api("registration.move", { registrationId: moved, expectedMappingVersion: version, destinationProjectId: source }),
        { status: 400, body: mutationRefusal("same_project", "invalid_request", 400) }, "A move into the registration's own project is refused.");
    });
    const moveKey = "installed-registration-move", moveInput = { registrationId: moved, expectedMappingVersion: version, destinationProjectId: destination };
    const moveReply = ok(await api("registration.move", moveInput, moveKey), "api registration.move");
    assert.deepEqual(Object.keys(moveReply), ["registration"]);
    assert.deepEqual(moveReply.registration, { registrationId: moved, projectId: destination, name: "Mutation source", port: offline.registration.port,
      mappingVersion: moveReply.registration.mappingVersion });
    const movedVersion = moveReply.registration.mappingVersion;
    assert(Number.isSafeInteger(movedVersion) && movedVersion > version, "The move stamps a new mapping version.");
    assert.deepEqual(await api("registration.move", moveInput, moveKey), { status: 200, body: moveReply }, "The API replays the keyed move.");
    assert.deepEqual(released(await rpc("registration_move", { ...moveInput, idempotencyKey: moveKey }), "mcp move replay"), moveReply, "MCP replays the API's keyed move.");
    assert.deepEqual(completed(moveKey), [["completed", 1]]);
    assert.deepEqual((await statusOf(source)).registrations, [], "The source project holds no registration after the move.");
    const destinationRegistrations = (await statusOf(destination)).registrations.map(entry => [entry.registrationId, entry.mappingVersion]).sort();
    assert.deepEqual(destinationRegistrations, [[detached, attached.registration.mappingVersion], [moved, movedVersion]].sort(), "The destination holds both registrations at their versions.");
    assert.deepEqual(mutationAudit(moved), [{ event: "project.created", actor: OPERATOR, registration: moved }, { event: "registration.moved", actor: installer, registration: moved }],
      "One registration.moved by the installation.");
    await unchanged("stale after the move", async () => {
      assert.deepEqual(await api("registration.detach", { registrationId: moved, expectedMappingVersion: version }),
        { status: 409, body: mutationRefusal("mapping_version_conflict", "conflict", 409) }, "The version before the move is stale.");
    });
    evidence.network.push({ surface: "api-bearer", mode: "token", operation: "registration.move", keyed: true, replayed: ["api", "mcp"], stale: "mapping_version_conflict",
      ownProject: "same_project", staleAfterMove: "mapping_version_conflict", author: "installation/installation_token" });

    // 6. registration.detach over MCP, keyed and replayed: the project remains, active, with its history.
    const detachKey = "installed-registration-detach", detachInput = { registrationId: detached, expectedMappingVersion: attached.registration.mappingVersion };
    const projectBefore = observe(db => db.prepare("SELECT status, revision FROM knowledge_projects WHERE id=?").get(destination)), historyBefore = projectHistory(destination);
    const detachReply = released(await rpc("registration_detach", { ...detachInput, idempotencyKey: detachKey }), "mcp registration_detach");
    assert.deepEqual(detachReply, { registrationId: detached, projectId: destination, detached: true });
    assert.deepEqual(released(await rpc("registration_detach", { ...detachInput, idempotencyKey: detachKey }), "mcp detach replay"), detachReply, "MCP replays the keyed detach.");
    assert.deepEqual(await api("registration.detach", detachInput, detachKey), { status: 200, body: detachReply }, "The API replays the MCP's keyed detach.");
    assert.deepEqual(completed(detachKey), [["completed", 1]]);
    assert.equal(observe(db => db.prepare("SELECT count(*) n FROM projects WHERE id=?").get(detached).n), 0, "The registration is gone.");
    assert.deepEqual(observe(db => db.prepare("SELECT status, revision FROM knowledge_projects WHERE id=?").get(destination)), projectBefore,
      "The project remains, neither archived nor revised.");
    assert.deepEqual(projectHistory(destination), historyBefore, "The detach leaves the project's history as it was.");
    assert.deepEqual((await statusOf(destination)).registrations.map(entry => entry.registrationId), [moved], "The project keeps its other registration.");
    assert.deepEqual(mutationAudit(detached), [{ event: "registration.attached", actor: installer, registration: detached }, { event: "project.removed", actor: installer, registration: detached }],
      "One removal row by the installation.");
    // The operator detaches the other registration over the connected CLI: the step leaves no registration of its own.
    const last = await json(currentCli, ["projects", "detach", moved, "--expected-mapping-version", String(movedVersion)]);
    assert.deepEqual(last, { registrationId: moved, projectId: destination, detached: true });
    assert.deepEqual(mutationAudit(moved).at(-1), { event: "project.removed", actor: OPERATOR, registration: moved });
    for (const projectId of [source, destination]) {
      const status = await statusOf(projectId);
      assert.deepEqual([status.projectId, status.status, status.registrations], [projectId, "active", []], "The project remains active without a registration.");
    }
    evidence.network.push({ surface: "mcp", mode: "token", operation: "registration.detach", keyed: true, replayed: ["mcp", "api"], projectRemains: "active, revision and history unchanged",
      author: "installation/installation_token" });
    evidence.network.push({ surface: "cli-socket", mode: "token", operation: "registration.detach", keyed: false, author: "operator/local_socket" });
  } finally { await stop(); }

  // 7. Better-auth: the zero-role agent is refused every mutation, keyed or not, and nothing is reserved or written.
  await json(currentCli, ["auth", "mode", "set", "better-auth"]); await start();
  try {
    const agentApi = bearerCall(agentToken), hidden = mutationRefusal("resource_not_found", "not_found", 404);
    const linkedVersion = observe(db => db.prepare("SELECT mapping_version v FROM projects WHERE id=?").get(repositories.linked).v);
    const cases = [
      ["project.create", { name: "Agent project" }, mutationRefusal("permission_denied", "forbidden", 403)],
      ["project.archive", { projectId: source, expectedRevision: 1 }, hidden],
      ["project.restore", { projectId: source, expectedRevision: 1 }, hidden],
      ["registration.attach", { projectId: source, name: "Agent registration", repositoryPath: attachedRepository, launchPreset: "none" }, hidden],
      ["registration.move", { registrationId: repositories.linked, expectedMappingVersion: linkedVersion, destinationProjectId: source }, hidden],
      ["registration.detach", { registrationId: repositories.linked, expectedMappingVersion: linkedVersion }, hidden],
    ];
    const missing = { ...MISSING_PROJECT_MUTATION_INPUTS };
    await unchanged("better-auth zero-role agent", async () => {
      for (const [id, input, expected] of cases) {
        const key = `installed-agent-${id.replace(".", "-")}`;
        assert.deepEqual(await agentApi(id, input), { status: expected.error.status, body: expected }, `api-bearer/better-auth agent ${id}`);
        assert.deepEqual(await agentApi(id, input, key), { status: expected.error.status, body: expected }, `api-bearer/better-auth agent keyed ${id}`);
        assert.deepEqual(mcpError(await rpc(MCP_TOOL(id), { ...input, idempotencyKey: `${key}-mcp` }, agentToken)), expected, `mcp/better-auth agent keyed ${id}`);
        if (expected === hidden) assert.deepEqual(await agentApi(id, missing[id]), { status: 404, body: hidden }, `api-bearer/better-auth agent ${id}: a missing target answers the same`);
        assert.deepEqual([idempotencyRecords(key), idempotencyRecords(`${key}-mcp`)], [[], []], `${id}: no key was reserved`);
      }
    });
    evidence.agent = { mode: "better-auth", actor: "agent (no role)", surfaces: ["api-bearer", "mcp"], create: "permission_denied",
      others: "resource_not_found, the same as a missing target", keyed: true, reserved: 0, written: false };
  } finally { await stop(); }
  await json(currentCli, ["auth", "mode", "set", "token"]);
  projectMutationEvidence.installed = { operations: PROJECT_MUTATIONS, ...evidence, leftBehind: "two active projects, no registration of the step" };
}
let report;
try {
  await mkdir(data, { mode: 0o700 }); await mkdir(state, { mode: 0o700 });
  const output = join(repository, "dist/rbac-artifacts"); await mkdir(output, { recursive: true, mode: 0o700 });
  const installEnv = await productionInstallEnvironment(root);
  // A supplied CI tarball is the exact release candidate; otherwise pack this checkout.
  const tarball = argument("--community") ? resolve(argument("--community"))
    : join(output, (await step("community-pack", async () => JSON.parse((await bounded("npm", ["pack", "--json", "--ignore-scripts", "--pack-destination", output], { cwd: repository })).stdout)[0])).filename);
  const communitySha256 = digest(await readFile(tarball));
  if (argument("--community-sha256")) assert.equal(communitySha256, argument("--community-sha256"), "Community tarball digest must match its provenance.");
  currentRoot = await step("clean-prefix-community-install", () => installProductionPrefix(tarball, join(root, "current"), root, installEnv, bounded));
  currentCli = join(currentRoot, "dist/cli/index.js"); native = await installedSqlite(currentRoot);
  assert(!currentRoot.startsWith(repository + "/"), "Installed package must not run from the source checkout.");
  // MCP clients come from the installed package, not the checkout.
  const sdk = join(currentRoot, "node_modules/@modelcontextprotocol/sdk/dist/esm");
  const { Client } = await import(pathToFileURL(join(sdk, "client/index.js")));
  const { StreamableHTTPClientTransport } = await import(pathToFileURL(join(sdk, "client/streamableHttp.js")));
  const { McpError } = await import(pathToFileURL(join(sdk, "types.js")));
  operationsSdk = { Client, StreamableHTTPClientTransport, McpError };
  const artifact = await providerArtifact(argument("--provider-dir"));
  assert.equal(digest(await readFile(artifact.path)), artifact.sha256);
  if (argument("--community") && argument("--provider-dir")) {
    const community = JSON.parse(await readFile(join(dirname(tarball), "provenance.json"), "utf8"));
    assert.equal(community.artifact.filename, tarball.slice(tarball.lastIndexOf("/") + 1));
    assert.equal(community.artifact.sha256, communitySha256);
    assert.equal(community.package.version, JSON.parse(await readFile(join(currentRoot, "package.json"), "utf8")).version);
    assertReleasePair(community, artifact.provenance);
  }
  // `npm install <tarball>` ignores a dependency's shrinkwrap and re-resolves; the
  // provider is extracted into its own directory and `npm ci` installs its lock.
  const providerRoot = join(root, "provider"), entry = join(providerRoot, "dist/index.js");
  await step("separate-optional-provider-install", async () => {
    await mkdir(providerRoot, { mode: 0o700 });
    await bounded("tar", ["-xzf", artifact.path, "-C", providerRoot, "--strip-components=1", "--no-same-owner"]);
    await bounded("npm", ["ci", "--prefix", providerRoot, "--omit=dev", "--ignore-scripts", "--no-audit", "--no-fund"], { env: installEnv });
  });
  const shippedLock = await readFile(join(providerRoot, "npm-shrinkwrap.json"));
  assert.equal(digest(shippedLock), artifact.dependencyLockSha256);
  await step("provider-installed-closure-matches-shipped-lock", async () => {
    const tree = JSON.parse((await bounded("npm", ["ls", "--prefix", providerRoot, "--all", "--omit=dev", "--json"], { env: installEnv })).stdout);
    // Unmet optional framework peers have no version and are not installed.
    const installed = new Set(), walk = node => { for (const [name, child] of Object.entries(node.dependencies ?? {})) { if (!child.version) continue; installed.add(`${name}@${child.version}`); walk(child); } };
    walk(tree);
    assert.deepEqual([...installed].sort(), [...shrinkwrapClosure(JSON.parse(shippedLock))].sort(), "Installed provider closure must equal the shipped lock.");
  });
  assert(!(await readFile(entry, "utf8")).includes("/test/"));
  let baselineArtifact = null;
  if (baseline === `public-${PUBLIC_BASELINE.version}`) {
    const directory = join(root, "baseline"); await mkdir(directory, { mode: 0o700 });
    const fetched = await step("public-baseline-fetch", async () => JSON.parse((await bounded("npm", ["pack", `${PUBLIC_BASELINE.name}@${PUBLIC_BASELINE.version}`, "--json", "--ignore-scripts", "--pack-destination", directory], { env: installEnv })).stdout)[0]);
    baselineArtifact = await verifyPublicBaseline(join(directory, fetched.filename));
    oldRoot = await step("public-baseline-install", () => installProductionPrefix(join(directory, fetched.filename), join(root, "old"), root, installEnv, bounded));
    oldCli = join(oldRoot, "dist/cli/index.js");
    assert.equal(JSON.parse(await readFile(join(oldRoot, "package.json"), "utf8")).version, PUBLIC_BASELINE.version);
  }
  const fresh = baseline === "fresh";
  // Fresh installs seed through the candidate itself; upgrades through the old release.
  const seedCli = fresh ? currentCli : oldCli, seedRoot = fresh ? currentRoot : oldRoot;
  const oldCliSha256 = digest(await readFile(seedCli));
  /**
   * Seeding. The upgraded lane uses the released version's own identity commands: its owner, agent, grants and
   * tokens. The fresh lane never has an owner (D3-1a): it generates the installation token once, configures the real
   * production provider once, selects better-auth with zero accounts, creates its human and agent with account.create
   * and issues the agent's tokens with account.token_issue under the controller lock (no implicit admin; D3-1c),
   * switches back to token mode and creates both projects with the operator's projects create under the controller
   * lock (D3-3b: the identity command is removed); after the start it attaches their repositories with projects attach.
   */
  let installation = null, freshAccounts = null, oldOwner = null;
  if (fresh) {
    installation = await step("fresh-installation-token", () => json(seedCli, ["auth", "token", "generate"]));
    freshAccounts = await step("fresh-provider-ready-better-auth-with-zero-accounts", async () => {
      assert.deepEqual(accountRows(), [], "A fresh installation has no account.");
      assert.deepEqual(ownerContinuity(), { record: [{ origin: "fresh", owners: 0, identity: 0, plan_hash: null }], members: [] }, "A fresh installation records that it never had an owner.");
      await json(seedCli, ["auth", "provider", "configure", "--input-stdin"], {}, { module: entry, origin, signingSecret: { kind: "generate" } });
      await json(seedCli, ["auth", "mode", "set", "better-auth"]);
      assert.deepEqual(await json(seedCli, ["account", "list"]), { items: [], nextCursor: null }, "better-auth is selected with zero accounts.");
      // The retired owner path stays closed, and the identity command is removed, the project creation it held included (D3-3b).
      await identityRemoved(seedCli, ["identity", "bootstrap-owner"]);
      await identityRemoved(seedCli, ["identity", "create-knowledge-project", "--name", "Refused in better-auth"], { WORKTREE_CONTROL_TOKEN: installation.token });
      const human = (await json(seedCli, ["account", "create", "human"])).account, agent = (await json(seedCli, ["account", "create", "agent"])).account;
      assert.deepEqual(human, newAccount(human.accountId, "human")); assert.deepEqual(agent, newAccount(agent.accountId, "agent"));
      for (const account of [human, agent]) {
        assert.deepEqual(await json(seedCli, ["account", "get", account.accountId]), { account: { ...account, roles: NO_ROLES, adminRevision: "0" } }, "No implicit admin on a fresh installation.");
        assert.deepEqual(accountAudit(account.accountId), [{ event: "account.created", actor: OPERATOR, kind: account.kind, method: "local_lock", changed: null, revokedTokens: null, reclaimedSessions: null }]);
      }
      assert.equal(observe(db => db.prepare("SELECT count(*) n FROM account_grants").get().n), 0, "No account grant exists on a fresh installation.");
      assert.equal(observe(db => db.prepare("SELECT count(*) n FROM knowledge_projects").get().n), 0, "No Knowledge project exists yet.");
      /**
       * D3-1c: the agent's tokens come from account.token_issue under the controller lock, while better-auth is selected
       * (rows 11.8 and 11.10: no token-mode issuer remains). The first is revoked with account.token_revoke before any
       * start (the stored credential every operations listener refuses); the second is the agent's one active token.
       */
      const lock = { actor: OPERATOR, method: "local_lock" };
      const revoked = delivered(await json(seedCli, ["account", "token-issue", agent.accountId, "--label", "revoked before upgrade"]), agent.accountId);
      assert.deepEqual(await json(seedCli, ["account", "token-revoke", agent.accountId, revoked.id]), { accountId: agent.accountId, tokenId: revoked.id, changed: true });
      const narrow = delivered(await json(seedCli, ["account", "token-issue", agent.accountId, "--label", "old narrow client"]), agent.accountId);
      assert.deepEqual(activeCredentials(agent.accountId), [narrow.id], "The agent holds exactly its one active token.");
      assert.deepEqual(byToken((await json(seedCli, ["account", "get", agent.accountId])).account.tokens.map(({ tokenId, label, status, expiresAt }) => ({ tokenId, label, status, expiresAt }))),
        byToken([tokenSummary(revoked.id, "revoked before upgrade", "revoked"), tokenSummary(narrow.id, "old narrow client", "active")]));
      assert.deepEqual(tokenAudit(agent.accountId), [tokenIssued(lock, revoked.id, 0), tokenRevoked(lock, revoked.id), tokenIssued(lock, narrow.id, 0)]);
      await json(seedCli, ["auth", "mode", "set", "token"]);
      accountEvidence.fresh = { owners: 0, continuity: "fresh", providerConfigured: "once, before better-auth", betterAuthWithZeroAccounts: true,
        created: ["human", "agent"], author: "operator/local_lock", accountGrants: 0, implicitAdmin: false, bootstrapOwner: "retired", identityCommand: "removed" };
      tokenEvidence.seeding = { lane: "fresh", by: "operator/local_lock (account.token_issue, account.token_revoke in better-auth)", issued: 2, revoked: 1, active: 1,
        audit: ["account.token_issued", "account.token_revoked", "account.token_issued"] };
      return { human: human.accountId, agent: agent.accountId, revoked, narrow };
    });
  } else oldOwner = await step("old-release-owner-and-history", () => json(seedCli, ["identity", "bootstrap-owner"]));
  /** The fresh lane's token-mode identity administrator is the installation token; the upgraded lane seeds as its released owner. */
  const seedEnv = fresh ? { WORKTREE_CONTROL_TOKEN: installation.token } : { WORKTREE_CONTROL_OWNER_TOKEN: oldOwner.token };
  const ownerEnv = fresh ? null : seedEnv;
  /**
   * D3-3b: a fresh project is the operator's projects create under the controller lock (operator/local_lock), without a
   * registration; the upgraded lane keeps the released identity create-knowledge-project. Both answer `{ id }` here.
   */
  const createProject = async name => {
    if (!fresh) return (await json(seedCli, ["identity", "create-knowledge-project", "--name", name], seedEnv)).project;
    const created = await json(seedCli, ["projects", "create", "--name", name]);
    assert.deepEqual(Object.keys(created).sort(), ["project", "registration"]); assert.equal(created.registration, null, `${name} is created without a registration`);
    assert.deepEqual(created.project, { projectId: created.project.projectId, name, status: "active", revision: 1 }, `${name} is a new active project`);
    assert.equal(typeof created.project.projectId, "string");
    assert.deepEqual(mutationAudit(created.project.projectId), [{ event: "project.created", actor: OPERATOR, registration: null }], `${name}: one project.created by the operator`);
    return { id: created.project.projectId };
  };
  const knowledge = await createProject("Preserved knowledge");
  const oldAgent = fresh ? { id: freshAccounts.agent } : (await json(seedCli, ["identity", "create-agent"], seedEnv)).principal;
  /** The one human of the fixture: the converted former owner, or the fresh lane's operator-created human. */
  const humanId = fresh ? freshAccounts.human : oldOwner.principalId;
  // Legacy Knowledge grants are seeded by the released package only: the candidate has no legacy grant writer (D3-1b,
  // rows 11.12 to 11.17), so the fresh lane's agent holds nothing until role.grant gives it a project role.
  if (!fresh) await json(seedCli, ["identity", "grant-knowledge", "--principal-id", oldAgent.id, "--project-id", knowledge.id, "--permissions", "knowledge:read,knowledge:write"], seedEnv);
  // The neighbouring project of the real-repository reads; the agent links its registration as released versions allowed.
  const neighbourKnowledge = await createProject("Neighbour knowledge");
  if (!fresh) await json(seedCli, ["identity", "grant-knowledge", "--principal-id", oldAgent.id, "--project-id", neighbourKnowledge.id, "--permissions", "knowledge:read,knowledge:write"], seedEnv);
  // Agent tokens, each `{ id, token }`. The released package keeps its own seeding (several tokens, one revoked by its
  // owner); the fresh lane's came from account.token_issue above, one token at a time, so it has no `revokedAfter`.
  const legacyToken = async label => legacyIssued(await json(seedCli, ["identity", "issue-agent-token", "--principal-id", oldAgent.id, "--label", label], seedEnv));
  const oldAgentCredential = fresh ? freshAccounts.narrow : await legacyToken("old narrow client");
  const revokedBefore = fresh ? freshAccounts.revoked : await legacyToken("revoked before upgrade");
  const revokedAfter = fresh ? null : await legacyToken("revoked after backup");
  if (!fresh) await json(seedCli, ["identity", "revoke-token", "--credential-id", revokedBefore.id], seedEnv);
  if (!fresh) tokenEvidence.seeding = { lane: "upgraded", by: `the released ${PUBLIC_BASELINE.version} identity commands (owner session)`, issued: 3, revoked: 1 };
  installation ??= await json(seedCli, ["auth", "token", "generate"]);
  /** The token-mode identity administrator from here on: the installation token (owner sessions are retired). */
  const installationEnv = { WORKTREE_CONTROL_TOKEN: installation.token };
  // A stored identity credential refused on every operations listener: the old owner session, or a revoked agent token.
  storedCredential = fresh ? revokedBefore.token : oldOwner.token;
  await start(seedCli, seedRoot);
  // The seeded history: the released package's agent writes it with its legacy grant over the released /api/knowledge.
  // The candidate's generic Knowledge command (D3-2b) runs on the operations surface through the private socket as the
  // reserved operator: the key is its flag, never an input field, and the installation token in its environment is not
  // read. Both answers release the task as `value`.
  const seedTask = { projectId: knowledge.id, title: "Old history", description: "Preserved" };
  const task = fresh
    ? await json(seedCli, ["knowledge", "create_task", "--json", JSON.stringify(seedTask), "--idempotency-key", "seed"], { WORKTREE_CONTROL_TOKEN: installation.token })
    : await json(seedCli, ["knowledge", "create_task", "--json", JSON.stringify({ ...seedTask, idempotencyKey: "seed" })], { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: oldAgentCredential.token });
  if (fresh) assert.deepEqual([task.value.title, task.value.createdBy], ["Old history", OPERATOR], "The fresh lane's seeded task is the operator's.");
  repositories = await step(fresh ? "fresh-real-git-registrations" : "old-release-real-git-registrations-and-runtime-links", async () => {
    const value = await gitRepositories();
    if (fresh) {
      /**
       * D3-3b: the operator attaches each repository to its project with projects attach, through the private socket
       * (operator/local_socket). Each registration has its parent from creation, a mapping version, and an ID of its own.
       */
      const attach = async (projectId, name, repositoryPath) => {
        const port = await freePort();
        const attached = await json(seedCli, ["projects", "attach", projectId, "--name", name, "--repository", repositoryPath, "--port", String(port), "--preset", "node"]);
        assert.deepEqual(Object.keys(attached), ["registration"], `${name}: attach answers { registration }`);
        const { registration } = attached;
        assert.deepEqual(Object.keys(registration).sort(), ["mappingVersion", "name", "port", "projectId", "registrationId"], `${name}: a registration summary`);
        assert.deepEqual([registration.projectId, registration.name, registration.port], [projectId, name, port], `${name}: attached to its project on its port`);
        assert(Number.isSafeInteger(registration.mappingVersion) && registration.mappingVersion > 0, `${name}: a stamped mapping version`);
        assert.equal(typeof registration.registrationId, "string"); assert.notEqual(registration.registrationId, projectId, `${name}: the registration ID is not the project's`);
        assert.equal(observe(db => db.prepare("SELECT count(*) n FROM knowledge_projects WHERE id=?").get(registration.registrationId).n), 0, `${name}: no project has the registration's ID`);
        assert.deepEqual(observe(db => db.prepare("SELECT parent_project_id AS parent, mapping_version AS version FROM projects WHERE id=?").get(registration.registrationId)),
          { parent: projectId, version: registration.mappingVersion }, `${name}: the stored parent and mapping version`);
        assert.deepEqual(mutationAudit(registration.registrationId), [{ event: "registration.attached", actor: OPERATOR, registration: registration.registrationId }],
          `${name}: one registration.attached by the operator`);
        return registration.registrationId;
      };
      value.linked = await attach(knowledge.id, "Linked registration", value.main);
      value.neighbourRegistration = await attach(neighbourKnowledge.id, "Neighbour registration", value.neighbour);
      return { ...value, projectId: knowledge.id, neighbourProjectId: neighbourKnowledge.id, upgradeLinks: false };
    }
    const register = async (name, repositoryPath) => {
      const response = await fetch(endpoint + "/api/projects", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${installation.token}` },
        body: JSON.stringify({ name, repositoryPath, port: await freePort(), launchPreset: "node" }) });
      assert.equal(response.status, 201, `The seeding version registers ${name}.`); return (await response.json()).project.id;
    };
    value.linked = await register("Linked registration", value.main); value.neighbourRegistration = await register("Neighbour registration", value.neighbour);
    // The released package's runtime links: the upgrade's accepted links turn them into parenthood.
    const agentEnv = { WORKTREE_CONTROL_KNOWLEDGE_TOKEN: oldAgentCredential.token };
    for (const [projectId, runtimeProjectId] of [[knowledge.id, value.linked], [neighbourKnowledge.id, value.neighbourRegistration]]) {
      const read = await json(seedCli, ["knowledge", "project", "--json", JSON.stringify({ projectId })], agentEnv), revision = (read.value ?? read).revision;
      await json(seedCli, ["knowledge", "link_runtime", "--json", JSON.stringify({ projectId, runtimeProjectId, expectedRevision: revision, idempotencyKey: `link-${runtimeProjectId}` })], agentEnv);
    }
    assert.deepEqual(observe(db => db.prepare("SELECT knowledge_project_id p, runtime_project_id r FROM knowledge_project_runtime_links WHERE unlinked_at IS NULL ORDER BY knowledge_project_id").all()),
      [{ p: knowledge.id, r: value.linked }, { p: neighbourKnowledge.id, r: value.neighbourRegistration }].sort((a, b) => a.p < b.p ? -1 : 1));
    return { ...value, projectId: knowledge.id, neighbourProjectId: neighbourKnowledge.id, upgradeLinks: true };
  });
  await stop();
  /**
   * D3-1c, dispositions point 16 (OPEN-19): agent tokens belong to better-auth. With the controller running in token
   * mode, every given account token (`{ id, token, accountId }`: an active agent_token row of that account, issued by
   * account.token_issue in better-auth) authenticates nowhere. The retired legacy Knowledge route answers it 404 and
   * the removed MCP address 410 like every bearer (D3-3b), and the operations API and /mcp/operations answer
   * credential_not_accepted_here, as for any bearer that is not the installation token. No refusal records a
   * credential use (last_used_at) or changes a credential, account, account grant, account audit or account record row.
   * The positive controls come after that comparison: the given installation token signs in on the operations API, reads the
   * restored or seeded task with knowledge.task on the operations API and /mcp/operations (D3-2b), reads the
   * attachment policy with knowledge.attachment_policy on both (D3-2c), gets the terminal answers of the retired
   * Knowledge route and the removed MCP address for all 37 legacy Knowledge operations (the lifecycle names with the
   * current revision change nothing), and is the installation on the operations API.
   */
  const tokenModeRefusesAccountTokens = async (tokens, installationToken, label) => {
    assert(tokens.length > 0, `${label}: at least one account token is checked`);
    assert.equal((await json(currentCli, ["auth", "status"])).activeMode, "token", `${label}: the running controller is in token mode`);
    const principals = [...new Set(tokens.map(entry => entry.accountId))];
    const written = () => ({ usage: principals.map(id => credentialUsage(id)), tokens: tokenState() }), before = written();
    const message = `${label}: an active account token must not authenticate in token mode`;
    for (const { id, token, accountId } of tokens) {
      assert.deepEqual(observe(db => db.prepare("SELECT principal_id, kind, status, revoked_at FROM principal_credentials WHERE id=?").get(id)),
        { principal_id: accountId, kind: "agent_token", status: "active", revoked_at: null }, `${label}: the refused token is an active agent token of its account`);
      await credentialRejected(sessionURL(), token, "credential_not_accepted_here", message); await credentialRejected(mcpURL, token, "credential_not_accepted_here", message);
      await knowledgeRouteRetired(token, knowledge.id);
      assert.deepEqual(await bearerCall(token)("session.describe", {}), { status: 401, body: operationRefusal("credential_not_accepted_here") }, `${label}: operations API`);
      assert.deepEqual(await bearerCall(token)("knowledge.task", { projectId: knowledge.id, taskId: task.value.id }), { status: 401, body: operationRefusal("credential_not_accepted_here") },
        `${label}: the operations content read`);
      const mcp = await fetch(mcpURL, { method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json, text/event-stream", Authorization: `Bearer ${token}` },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-03-26", capabilities: {}, clientInfo: { name: "token-mode-account-token", version: "1" } } }) });
      assert.equal(mcp.status, 401, `${label}: operations MCP`); assert.deepEqual(await mcp.json(), operationRefusal("credential_not_accepted_here"), `${label}: operations MCP`);
    }
    assert.deepEqual(written(), before, `${label}: no refusal recorded a credential use or wrote a credential, account or account audit row`);
    const authenticated = await bearerProbe(sessionURL(), installationToken); await authenticated.arrayBuffer();
    assert.equal(authenticated.status, 200, `${label}: the installation token passes the authentication that refused the account tokens`);
    await knowledgeChecks.taskRead(`${label}: installation`, installationToken, { projectId: knowledge.id, taskId: task.value.id, title: "Old history", visible: true });
    const operationsAttachmentPolicy = await knowledgeChecks.attachmentPolicyRead(`${label}: installation`, installationToken, { projectId: knowledge.id, visible: true });
    await knowledgeChecks.legacySurface(`${label}: legacy installation`, { secret: installationToken, call: legacyKnowledgeCall(installationToken),
      authority: "installation", projectId: knowledge.id });
    const described = await bearerCall(installationToken)("session.describe", {});
    assert.equal(described.status, 200); assert.deepEqual([described.body.mode, described.body.listener, described.body.actor.kind], ["token", "api", "installation"], `${label}: the installation on the operations API`);
    return { tokens: tokens.map(entry => entry.id), removedMcpAddress: 410, knowledge: "retired route: 404 not_found", operationsApi: "credential_not_accepted_here",
      operationsMcp: "credential_not_accepted_here", operationsKnowledgeTask: "credential_not_accepted_here", credentialUseRecorded: false, rowsWritten: false,
      installation: { operationsTaskRead: ["api", "mcp"], operationsAttachmentPolicy, legacyKnowledge: "retired (404 route, 410 MCP address, project unchanged)",
        legacyRetired: `${RETIRED_LEGACY_KNOWLEDGE.length} operations refused on both`, operationsActor: "installation" } };
  };
  /**
   * The same account token in better-auth, where it belongs. Its account holds no account grant and no live legacy
   * grant. The operations API names the agent account, and knowledge.task on the API and /mcp/operations answers like a
   * missing project (D3-2b), and so does knowledge.attachment_policy (D3-2c). The 37 legacy
   * Knowledge operations get the terminal answers of the retired route and the removed MCP address (D3-3b).
   * A failed connection, a protocol error or a rejected call is not a denial and fails the step.
   */
  const betterAuthAgentWithoutGrant = async ({ token, accountId }, label) => {
    assert.equal((await json(currentCli, ["auth", "status"])).activeMode, "better-auth", `${label}: the running controller is in better-auth mode`);
    assert.deepEqual(accountGrantRows(accountId), [], `${label}: the agent holds no account grant`);
    assert.equal(observe(db => db.prepare("SELECT count(*) n FROM knowledge_project_grants WHERE principal_id=? AND revoked_at IS NULL").get(accountId).n), 0, `${label}: the agent holds no live legacy grant`);
    const described = await bearerCall(token)("session.describe", {});
    assert.equal(described.status, 200, `${label}: the account token authenticates in better-auth`);
    assert.deepEqual([described.body.mode, described.body.listener, described.body.actor], ["better-auth", "api", { kind: "agent", accountId }], `${label}: the operations API names the agent account`);
    const operationsKnowledgeTask = await knowledgeChecks.taskRead(`${label}: a credential without a role`, token, { projectId: knowledge.id, taskId: task.value.id, visible: false });
    const operationsAttachmentPolicy = await knowledgeChecks.attachmentPolicyRead(`${label}: a credential without a role`, token, { projectId: knowledge.id, visible: false });
    await knowledgeChecks.legacySurface(`${label}: legacy agent`, { secret: token, call: legacyKnowledgeCall(token), authority: "agent", projectId: knowledge.id });
    return { accountId, operationsActor: "agent", operationsKnowledgeTask, operationsAttachmentPolicy, legacyKnowledge: "retired (404 route, 410 MCP address, project unchanged)",
      knowledge: "retired route: 404 not_found",
      legacyRetired: `${RETIRED_LEGACY_KNOWLEDGE.length} operations refused on both`, accountGrants: 0, liveLegacyGrants: 0 };
  };
  const continuity = () => observe(db => ({ schema: db.prepare("SELECT max(version) n FROM schema_migrations").get().n,
    principal: db.prepare("SELECT id,kind,status FROM remote_principals WHERE id=?").get(humanId),
    grants: db.prepare("SELECT * FROM knowledge_project_grants ORDER BY principal_id,project_id").all(),
    credentials: db.prepare("SELECT * FROM principal_credentials ORDER BY id").all(),
    audit: db.prepare("SELECT * FROM controller_audit_events ORDER BY id").all(),
    // S2: every Knowledge history row with its author labels, and the table's AUTOINCREMENT watermark.
    history: db.prepare("SELECT * FROM knowledge_history ORDER BY id").all(),
    historySequence: db.prepare("SELECT seq FROM sqlite_sequence WHERE name='knowledge_history'").get()?.seq ?? null }));
  const before = continuity();
  let oldBackup;
  if (baseline === `public-${PUBLIC_BASELINE.version}`) {
    oldBackup = join(root, "home", "worktree-control-backups", "0.1.1-before-0.2.0");
    await mkdir(join(root, "home")); await chmod(join(root, "home"), 0o750);
    await step("public-0.1.1-application-backup-under-private-parent", async () => {
      const manifest = await json(oldCli, ["backup", "create", oldBackup, "--idempotency-key", RELEASED_COPY_KEY]);
      assert.equal(manifest.database.schemaVersion, PUBLIC_BASELINE.schema);
    });
  }
  if (fresh) assert.equal(before.schema, CURRENT_SCHEMA); else assert(before.schema < CURRENT_SCHEMA);
  const marker = () => observe(db => db.prepare("SELECT state, plan_hash FROM upgrade_marker").get());
  const maintenanceBackups = join(root, "maintenance-backups");
  let planHash = null, resetEvidence = null;
  // Credentials used from here on. The fresh lane keeps the seeded ones (no upgrade happened). After an
  // upgrade only the installation token (the token-mode identity administrator; owner sessions are retired)
  // and a newly issued agent credential authorize; the pre-upgrade ones keep their own names and are only
  // ever expected to be rejected.
  let currentAgentCredential = oldAgentCredential;
  if (fresh) {
    await step("fresh-install-fence-current", async () => { const status = await json(currentCli, ["auth", "fence", "inspect"]); assert.equal(status.code, "security_fence_current"); assert.equal(status.establishmentAllowed, false); assert.equal(status.nextStep, "upgrade inspect"); });
    await step(`fresh-install-schema-${CURRENT_SCHEMA}-marker-complete-and-upgrade-current`, async () => {
      assert.deepEqual(marker(), { state: "complete", plan_hash: null }, "A fresh installation starts with a complete marker and no plan hash.");
      const files = await sourceFiles();
      const inspection = await json(currentCli, ["upgrade", "inspect"]);
      assert.equal(inspection.state, "current"); assert.equal(inspection.nextStep, "none"); assert.equal(inspection.schemaVersion, CURRENT_SCHEMA);
      assert.equal(inspection.planHash, undefined); assert.equal(inspection.appliedPlan, null);
      assert.deepEqual(await sourceFiles(), files, "Inspecting a current database writes nothing, and no plan.");
      // S2: the fresh installation's own initialization wrote the reserved author in step 56.
      assertReservedOperator("fresh installation");
    });
  } else {
    await step("pre-fence-ordinary-refusal-preserves-database", async () => {
      const files = await sourceFiles();
      for (const args of [["auth", "status"], ["start", "--service-mode", "--no-open", "--host", "127.0.0.1", "--port", String(await freePort()), "--mcp-port", String(await freePort())]]) {
        await fenceRefusal(currentCli, args, "security_fence_establishment_required");
      }
      assert.deepEqual(await sourceFiles(), files, "Refused openings leave the 0.1.1 database and its WAL as they were.");
    });
    const preflight = await json(currentCli, ["auth", "fence", "inspect"]);
    assert.equal(preflight.establishmentAllowed, true); assert.equal(preflight.schemaVersion, before.schema); assert.equal(preflight.nextStep, "auth fence establish");
    await step("protected-fence-establish-with-backup", async () => {
      const established = await json(currentCli, ["auth", "fence", "establish", "--expect", preflight.preflight, "--backup-dir", maintenanceBackups]);
      assert.equal(established.trusted, true); assert.equal(established.changed, true); assert.equal(established.schemaVersion, CURRENT_SCHEMA);
      assert.equal(established.nextStep, "upgrade inspect", "An established fence points to the upgrade, not to an ordinary start.");
      assert.match(established.backup, new RegExp(`/pre-establishment-v${before.schema}-[0-9a-f-]{36}$`));
      assert.equal(JSON.parse(await readFile(join(established.backup, "manifest.json"), "utf8")).database.schemaVersion, before.schema);
      assert.deepEqual(marker(), { state: "pending", plan_hash: null }, `Establishment brings the structure to ${CURRENT_SCHEMA} with the marker pending.`);
      // S2: the structure is current but only the explicit upgrade act creates the reserved author.
      assert.deepEqual(before.history.filter(row => row.principal_id === OPERATOR), [], "The released history names no reserved author.");
      assert.deepEqual(reservedRows(), [], "Establishment does not create the reserved author.");
    });
    await step("upgrade-required-refusal-preserves-database", async () => {
      const files = await sourceFiles(), copies = (await readdir(maintenanceBackups)).sort(), port = await freePort();
      for (const args of [["start", "--service-mode", "--no-open", "--host", "127.0.0.1", "--port", String(port), "--mcp-port", String(await freePort())], ["auth", "status"]]) {
        assert.deepEqual(await refusal(currentCli, args, ownerEnv), UPGRADE_REQUIRED, `${args[0]} must refuse with upgrade_required`);
      }
      // D3-3b: the identity command is removed whole, create-knowledge-project included, before any store is opened.
      await identityRemoved(currentCli, ["identity", "create-knowledge-project", "--name", "Refused before the upgrade"], ownerEnv);
      // D3-1a, D3-1b, D3-1c and D3-3b: the account, token, role and project commands open the same store and get the same refusal before anything is read.
      for (const args of [["account", "list"], ["account", "token-issue", oldAgent.id], ["account", "token-revoke", oldAgent.id, revokedAfter.id],
        ["role", "list", knowledge.id], ["admin-role", "grant", oldOwner.principalId, "--expected-revision", "0"], ["projects", "create", "--name", "Refused before the upgrade"],
        ["projects", "archive", knowledge.id, "--expected-revision", "1"]]) {
        const refused = await refusal(currentCli, args);
        assert.equal(refused.code ?? refused.error?.reason, "upgrade_required", `${args.join(" ")} must refuse with upgrade_required`);
      }
      assert.equal(await accepting(port), false, "A refused start opens no listener.");
      assert.deepEqual(await sourceFiles(), files, "A refused opening writes nothing.");
      assert.deepEqual((await readdir(maintenanceBackups)).sort(), copies, "A refused opening takes no backup.");
    });
    const storedPolicy = () => observe(db => db.prepare("SELECT value_json FROM controller_settings WHERE key='authentication'").get().value_json);
    const policyBefore = storedPolicy();
    const inspection = await step("upgrade-inspect-reviews-the-reset", async () => {
      const value = await json(currentCli, ["upgrade", "inspect", ...await decisionsArgs()]);
      assert.equal(value.state, "upgrade_needed"); assert.equal(value.nextStep, "upgrade apply"); assert.equal(value.marker, "pending");
      assertLinkedReview(value);
      assert.equal(value.schemaVersion, CURRENT_SCHEMA); assert.equal(value.target, CURRENT_SCHEMA); assert.match(value.planHash, /^[0-9a-f]{64}$/);
      const authority = value.review.authority, active = kind => before.credentials.filter(row => row.kind === kind && row.status === "active").length;
      assert.deepEqual(authority.admin, { decision: "grant", accountId: oldOwner.principalId });
      // D3-1a: the plan converts the one active owner to a human account and grants it the installation admin role.
      assertAccountReview("public-0.1.1 upgrade", value, { conversion: "convert", owners: [{ id: oldOwner.principalId, status: "active" }],
        admin: { decision: "grant", accountId: oldOwner.principalId } });
      assert.deepEqual(value.review.accounts.ownerSessions, { active: active("owner_session"), revoked: before.credentials.filter(row => row.kind === "owner_session" && row.status === "revoked").length });
      for (const kind of ["agent_token", "owner_session"]) {
        const entry = authority.credentials.find(item => item.kind === kind);
        assert(active(kind) > 0); assert.equal(entry.active, active(kind)); assert.equal(entry.revokes, active(kind));
      }
      const grants = authority.grantTables.find(item => item.table === "knowledge_project_grants");
      assert.equal(grants.rows, before.grants.length); assert.equal(grants.revokes, before.grants.filter(row => row.revoked_at === null || row.revoked_at === undefined).length);
      assert(Array.isArray(value.acts) && value.acts.length > 0, "The review lists the operator's lines.");
      assertOperatorReview("public-0.1.1 upgrade", value, "create");
      // F2: only a legacy installation is converted, on the operator's decision; an active token mode takes none and stays.
      assert.deepEqual(value.review.authentication, { policy: "keep", mode: "token", tokenStored: true });
      return value;
    });
    await step("upgrade-required-offline-session-describe", async () => {
      const result = await refusal(currentCli, ["session", "describe"]);
      assert.equal(result.code, "upgrade_required"); assert.equal(result.nextStep, "upgrade inspect");
      assert.equal(existsSync(join(state, "controller.lock")), false);
      assert.equal(existsSync(join(data, "state.sqlite3.owner.lock")), false);
    });
    await step("upgrade-apply-with-pre-upgrade-backup", async () => {
      const result = await json(currentCli, ["upgrade", "apply", "--expect", inspection.planHash, "--backup-dir", maintenanceBackups]);
      assert.equal(result.state, "current"); assert.equal(result.alreadyApplied, false); assert.equal(result.planHash, inspection.planHash);
      assert.equal(result.schemaVersion, CURRENT_SCHEMA); assert.equal(result.planRemoved, true);
      assert.match(result.backup, new RegExp(`/pre-upgrade-v${CURRENT_SCHEMA}-[0-9a-f-]{36}$`));
      assert.equal(JSON.parse(await readFile(join(result.backup, "manifest.json"), "utf8")).database.schemaVersion, CURRENT_SCHEMA);
      assert.deepEqual(marker(), { state: "complete", plan_hash: inspection.planHash });
      assertLinkedParents();
      assertReservedOperator("public-0.1.1 upgrade apply");
      assert(storedPolicy() === policyBefore, "The upgrade keeps the authentication mode, the installation token and its generation.");
      planHash = inspection.planHash;
      // D3-1a: the owner is now a human account with its ID and status; the conversion is recorded once, with the plan.
      assert.deepEqual(accountRows().filter(row => row.kind === "owner"), [], "No principal keeps the retired owner kind.");
      assert.deepEqual(ownerContinuity(), { record: [{ origin: "upgrade", owners: 1, identity: 1, plan_hash: planHash }],
        members: [{ principal_id: oldOwner.principalId, source_status: "active" }] });
    });
  }
  await step(fresh ? "fresh-install-keeps-accounts-grants-and-history" : "upgrade-resets-authority-converts-owner-and-keeps-history", async () => {
    const after = continuity();
    // Later migrations may add columns; compare every value that existed before.
    const columns = rows => rows.length ? Object.keys(rows[0]) : [];
    const projected = (rows, names) => rows.map(row => Object.fromEntries(names.map(name => [name, row[name]])));
    // The upgrade converts the owner in place: the same ID and status, kind human. A fresh human stays as it was created.
    assert.equal(after.schema, CURRENT_SCHEMA); assert.deepEqual(after.principal, fresh ? before.principal : { ...before.principal, kind: "human" });
    if (!fresh) assert.equal(before.principal.kind, "owner", "The released version seeded an owner principal.");
    assert.deepEqual(projected(after.audit.slice(0, before.audit.length), columns(before.audit)), before.audit);
    assert.equal(observe(db => db.prepare("SELECT title FROM knowledge_tasks WHERE id=?").get(task.value.id).title), "Old history");
    // S2: every earlier history row keeps its author labels (none is relabelled to the operator), and the watermark never moves back.
    assert(before.history.length > 0, "The seeded installation has Knowledge history.");
    assert.deepEqual(projected(after.history.slice(0, before.history.length), columns(before.history)), before.history, "Earlier history keeps every value, including its author labels.");
    assert(after.historySequence >= before.historySequence, "The history watermark never moves back.");
    operatorProvenance.history = { preservedRows: before.history.length, relabelled: 0,
      methods: [...new Set(before.history.map(row => row.authentication_method))].sort(), watermarkKept: true };
    if (fresh) {
      assert.deepEqual(projected(after.grants, columns(before.grants)), before.grants);
      assert(JSON.stringify(projected(after.credentials, columns(before.credentials))) === JSON.stringify(before.credentials), "Every credential field must be preserved.");
      return;
    }
    // Every grant and credential row is kept, and none authorizes any more.
    const key = row => `${row.principal_id}/${row.project_id}`;
    assert.deepEqual(after.grants.map(key), before.grants.map(key)); assert(after.grants.every(row => row.revoked_at !== null), "Every old grant is revoked.");
    assert.deepEqual(after.credentials.map(row => [row.id, row.kind]), before.credentials.map(row => [row.id, row.kind]));
    assert(after.credentials.every(row => row.status === "revoked"), "Every pre-upgrade credential is revoked.");
    const admin = observe(db => db.prepare("SELECT account_id, role, scope_kind, project_id FROM account_grants").all());
    assert.deepEqual(admin, [{ account_id: oldOwner.principalId, role: "admin", scope_kind: "installation", project_id: null }]);
    resetEvidence = { credentialsRevoked: after.credentials.length, grantsRevoked: after.grants.length, adminGrant: "owner" };
  });
  await step("community-token-mode-without-provider", async () => {
    // The installation token and the mode are kept by the upgrade.
    assert.equal((await json(currentCli, ["auth", "status"])).mode, "token");
    await operationOffline("token"); await start();
    await operationApi("token", installation.token); await operationSocket("token", installation.token);
    const cookieRefused = await cookieJar().call("/api/operations/session.describe", {}, { Cookie: "__Secure-wtc.session_token=invalid" });
    assert.equal(cookieRefused.status, 401); assert.deepEqual(cookieRefused.body, operationRefusal("credential_not_accepted_here"));
    matrixCell("api-cookie", "token", null, "api", "credential_not_accepted_here", "community-token-mode-without-provider");
    const authorized = await bearerProbe(sessionURL(), installation.token); await authorized.arrayBuffer();
    assert.equal(authorized.status, 200, "Installation token must keep working without a provider.");
    const anonymous = await bearerProbe(sessionURL()); await anonymous.arrayBuffer(); assert.equal(anonymous.status, 401);
    await mcpAddressRemoved("removed-address/token installation", "token", installation.token, "installation", [revokedBefore.token]);
    await knowledgeChecks.legacySurface("removed-address/token installation", { secret: installation.token, call: legacyKnowledgeCall(installation.token), authority: "installation", projectId: knowledge.id });
    // Rejected over HTTP and MCP: a credential revoked before the upgrade, and after an upgrade every pre-upgrade one.
    const rejected = fresh ? [revokedBefore] : [revokedBefore, oldOwner, oldAgentCredential, revokedAfter];
    for (const { token } of rejected) for (const url of [sessionURL(), mcpURL]) await credentialRejected(url, token, tokenModeRefusal(token));
    if (fresh) {
      // D3-1c, dispositions point 16: the seeded agent's one active token came from account.token_issue in better-auth,
      // and the first token-mode start after its issue already refuses it on every path. Its better-auth use is proven
      // in account-tokens-refused-in-token-mode-and-agent-denied-without-grant-in-better-auth.
      tokenEvidence.modeBoundary.push({ label: "fresh seeded token, first token-mode start",
        tokenMode: await tokenModeRefusesAccountTokens([{ id: oldAgentCredential.id, token: oldAgentCredential.token, accountId: oldAgent.id }], installation.token, "fresh seeded token") });
    }
    await stop();
  });
  if (!fresh) {
    await step("retired-owner-paths-and-new-agent-denied-without-grant", async () => {
      // D3-1a: owner sessions, owner recovery and the agent CRUD of the identity commands are retired, and the
      // provider's owner and human administration with them; nothing substitutes another path, and nothing is written.
      const unchanged = { authority: authorityState(), accounts: accountState() };
      for (const args of [["identity", "recover-owner"], ["identity", "bootstrap-owner"], ["identity", "create-agent"], ["identity", "list-agents"],
        ["identity", "revoke-agent", "--principal-id", oldAgent.id], ["identity", "list-agent-tokens", "--principal-id", oldAgent.id]]) {
        await identityRemoved(currentCli, args, installationEnv);
      }
      for (const args of [["auth", "provider", "owner", "create", "--input-stdin"], ["auth", "provider", "human", "create", "--input-stdin"],
        ["auth", "provider", "human", "list"], ["auth", "provider", "human", "disable", "--principal-id", humanId]]) {
        assert.equal((await refusal(currentCli, args)).code, "invalid_input", `${args.slice(2).join(" ")} is retired`);
      }
      assert.deepEqual({ authority: authorityState(), accounts: accountState() }, unchanged, "The retired commands wrote nothing.");
      accountEvidence.retired = { identity: ["recover-owner", "bootstrap-owner", "create-agent", "list-agents", "revoke-agent", "list-agent-tokens"],
        provider: ["owner create", "human create", "human list", "human disable"], written: false };
      // The new agent credential of the upgraded agent comes from the operator's account.token_issue in better-auth
      // mode (D3-1c), once the provider is configured; see account-tokens-refused-in-token-mode-and-agent-denied-without-grant-in-better-auth.
    });
  }
  await step("worker-registered-and-verified-token-mode", async () => {
    const { repo, commitSha: executedCommit } = await remoteRepository();
    const created = await json(currentCli, ["projects", "create", "--name", "Worker fixture", "--repository", repo, "--port", String(await freePort()), "--preset", "none"]);
    projectWithRegistration(created, "Worker fixture");
    const { projectId } = created.project, workerId = REMOTE_WORKER, commitSha = "a".repeat(40), presetId = "node:test";
    // D3-12: the running controller alone registers a worker; the removed commands answer with their replacement and write nothing.
    const register = ["worker", "register", projectId, "--worker", workerId, "--name", "Installed worker", ...REMOTE_PRESETS.flatMap(id => ["--preset", id]), "--idempotency-key", "installed-worker-register"];
    const submit = ["remote-verification", "submit", projectId, "--worker", workerId, "--commit", commitSha, "--preset", presetId, "--idempotency-key", "installed-remote-submit"];
    for (const args of [register, submit]) assert.equal((await refusal(currentCli, args)).error.reason, "controller_unavailable");
    for (const [args, answer] of REMOVED_REMOTE_COMMANDS) {
      const removed = await command(currentCli, args);
      assert.deepEqual([removed.code, removed.stdout, removed.stderr.trim().split("\n").at(-1)], [1, "", answer], `${args.slice(0, 2).join(" ")} is removed`);
    }
    remoteEvidence.removedCommands = REMOVED_REMOTE_COMMANDS.map(([args]) => args.slice(0, 2).join(" "));
    const installed = await remoteWorkerInstallation(repo);
    await start(); await operationWorker("token", installation.token);
    const registration = { projectId, workerId, name: "Installed worker", presetIds: REMOTE_PRESETS }, api = bearerCall(installation.token);
    const registered = await json(currentCli, register);
    assert.deepEqual(registered, { ...registration, accountId: null, generation: 1 });
    assert.deepEqual(await json(currentCli, register), registered, "The key replays the registration.");
    assert.deepEqual(testRunValue(await api("worker.register", registration), "token: register over the API"), registered, "The installation registers it again without a new generation.");
    assert.deepEqual(await api("worker.register", { ...registration, accountId: MISSING_ACCOUNT }), { status: 400, body: mutationRefusal("worker_account_not_supported", "invalid_request", 400) });
    remoteFixture = { registration, registered, commitSha: executedCommit, installation: installed };
    // The protocol by hand. The worker presents the installation token on its own listener.
    const poll = (secret = installation.token) => workerOperation(secret, "worker.poll", { version: 2, workerId });
    const report = body => workerOperation(installation.token, "worker.report", { version: 2, workerId, report: { localRunId: "installed-run", logs: [], ...body } });
    assert.deepEqual(await poll(), { status: 200, body: { version: 2, assignments: [], cancellations: [] } });
    assert.deepEqual(await poll(null), { status: 401, body: operationRefusal("credential_required") });
    assert.deepEqual(await poll(storedCredential), { status: 401, body: operationRefusal("credential_not_accepted_here") });
    const request = await json(currentCli, submit), { requestId } = request;
    assert.deepEqual([request.phase, request.projectId, request.workerId, request.commitSha, request.presetId], ["pending", projectId, workerId, commitSha, presetId]);
    assert.equal((await json(currentCli, submit)).requestId, requestId, "The key replays the submission.");
    const delivered = await poll(), [assignment] = delivered.body.assignments, { attemptId } = assignment;
    assert.deepEqual(assignment, { projectId, workerId, commitSha, presetId, requestId, attemptId });
    assert.deepEqual((await poll()).body.assignments, [assignment], "A lost answer is delivered again.");
    for (let index = 0; index < 2; index++) assert.deepEqual(await report({ attemptId, sequence: 1, phase: "preparing" }), { status: 200, body: { version: 2, acceptedSequence: 1 } });
    assert.equal((await json(currentCli, ["remote-verification", "cancel", requestId])).cancellationRequested, true);
    assert.deepEqual((await poll()).body.cancellations, [attemptId]);
    assert.equal((await report({ attemptId, sequence: 2, phase: "cancelled" })).status, 200);
    const ended = await json(currentCli, ["remote-verification", "status", requestId]);
    assert.deepEqual([ended.phase, ended.attempt.phase, ended.own, ended.executionUncertain], ["cancelled", "cancelled", true, false]);
    assert.deepEqual((await json(currentCli, ["remote-verification", "logs", requestId])).logs, []);
    remoteEvidence.protocol = { mode: "token", delivery: "one assignment, delivered again after a lost answer", report: "a repeated report is accepted once", ended: ended.phase,
      refused: ["no credential", "a revoked credential", "offline registration and submission"] };
    // The installed worker process executes a request submitted over MCP; the CLI prints what the API reads.
    const client = await operationsClient("installed-remote-token", installation.token);
    try {
      const executed = await withRemoteWorker(installation.token, () => remoteExecution("token", { call: testRunCall(client), read: bearerRead(installation.token) }));
      assert.deepEqual((await json(currentCli, ["remote-verification", "status", executed.requestId])).attempt, executed.status.attempt);
      assert.deepEqual(await json(currentCli, ["remote-verification", "logs", executed.requestId]), executed.output);
    } finally { await closeClient(client); }
    remoteEvidence.modes.token = { registered: "cli-socket, replayed; api, same generation", submitted: "mcp, replayed", worker: "installed process, installation token", outcome: "succeeded", executions: 1 };
    await stop();
  });
  await step("community-open-mode-without-provider", async () => {
    await json(currentCli, ["auth", "mode", "set", "open"]); await operationOffline("open"); await exposedWorkerListener(); await start();
    await operationApi("open"); await operationSocket("open");
    // Open mode takes no credential: the caller without one is the installation, on /mcp/operations alone.
    await mcpAddressRemoved("removed-address/open installation", "open", undefined, "installation", [installation.token]);
    await knowledgeChecks.legacySurface("removed-address/open installation", { secret: null, call: legacyKnowledgeCall(undefined), authority: "installation", projectId: knowledge.id });
    await installationTestRun("open", undefined, { registrationId: repositories.neighbourRegistration, worktreePath: repositories.neighbour, phase: "passed" });
    await installationSystem("open", undefined, { registrationId: repositories.neighbourRegistration, worktreePath: repositories.neighbour });
    await installationEvents("open", undefined, { registrationId: repositories.neighbourRegistration, worktreePath: repositories.neighbour });
    const cookieRefused = await cookieJar().call("/api/operations/session.describe", {}, { Cookie: "__Secure-wtc.session_token=invalid" });
    assert.equal(cookieRefused.status, 401); assert.deepEqual(cookieRefused.body, operationRefusal("credential_in_open_mode"));
    matrixCell("api-cookie", "open", null, "api", "credential_in_open_mode", "community-open-mode-without-provider");
    const anonymous = await bearerProbe(sessionURL()); await anonymous.arrayBuffer(); assert.equal(anonymous.status, 200);
    const unstarted = await remoteVerificationOpen();
    await stop(); await json(currentCli, ["auth", "mode", "set", "token"]);
    // Whoever could act as the installation in open mode may not be able to in the next one.
    assert.equal(observe(db => db.prepare("SELECT phase FROM remote_verification_requests WHERE id=?").get(unstarted).phase), "cancelled", "Another mode cancels the installation's request that no worker has.");
    remoteEvidence.modeChange = { from: "open", to: "token", pendingRequestOfTheInstallation: "cancelled" };
  });
  /**
   * D3-1d, operator-first enrollment with the real provider, while the controller is stopped. The provider is
   * configured first (the fresh lane did so once, before selecting better-auth with zero accounts). The removed
   * `auth provider enroll` and `auth provider recover` are refused as invalid input before the store is opened, and in
   * token mode `account enroll` and `account recover` are accounts_not_enabled. In better-auth the operator, under the
   * controller lock (local_lock), is refused a key (nothing is retained offline) and a recovery of the unenrolled
   * human (not_linked), then enrolls the one human: exactly the receipt, the enrollment active, the audit row with the
   * operator as author and the receipt's revision, no grant, no retained record. A second enrollment is
   * subject_conflict. In the fresh lane no administrator exists: the operator alone can make the first sign-in.
   * Token mode is selected again for the steps that follow.
   */
  await step(fresh ? "real-provider-account-enroll-operator-created-human" : "real-provider-configure-account-enroll-converted-human", async () => {
    if (!fresh) await json(currentCli, ["auth", "provider", "configure", "--input-stdin"], {}, { module: entry, origin, signingSecret: { kind: "generate" } });
    assert.equal((await json(currentCli, ["auth", "provider", "status"])).configuration, "valid", "The provider is configured before any enrollment.");
    const enrollment = { email: HUMAN_EMAIL, name: fresh ? "Fresh human" : "Converted human", password };
    // The removed provider commands: refused before any input is read or the store is opened.
    const files = await sourceFiles(), unchanged = { accounts: accountState(), provider: providerState() };
    const removed = [[["enroll", "--principal-id", humanId, "--input-stdin"], enrollment], [["recover", "--principal-id", humanId, "--input-stdin"], { newPassword: replacement }],
      [["recover", "--principal-id", humanId, "--input-stdin"], { newPassword: replacement, factors: "reset" }], [["enroll", humanId, "--input-stdin"], enrollment]];
    for (const [args, body] of removed) {
      assert.equal((await refusal(currentCli, ["auth", "provider", ...args], {}, body)).code, "invalid_input", `auth provider ${args[0]} is removed`);
    }
    assert.deepEqual(await sourceFiles(), files, "The removed provider commands left the database, WAL, witness and plan as they were.");
    // Token mode: the account commands are accounts_not_enabled (after the input checks), and nothing changes.
    assert.equal((await json(currentCli, ["auth", "status"])).configuredMode, "token");
    assert.deepEqual(await refusal(currentCli, ["account", "enroll", humanId, "--input-stdin"], {}, enrollment), accountsNotEnabled("account.enroll"), "No enrollment in token mode.");
    assert.deepEqual(await refusal(currentCli, ["account", "recover", humanId, "--input-stdin"], {}, { newPassword: replacement }), accountsNotEnabled("account.recover"), "No recovery in token mode.");
    assert.deepEqual({ accounts: accountState(), provider: providerState() }, unchanged, "The removed and refused commands wrote nothing.");
    await json(currentCli, ["auth", "mode", "set", "better-auth"]);
    const lock = { actor: OPERATOR, method: "local_lock" }, roles = roleState(), auditBefore = providerAudit(humanId), admins = installationAdmins();
    const detail = (await json(currentCli, ["account", "get", humanId])).account;
    assert.deepEqual([detail.kind, detail.status, detail.enrollment], ["human", "active", "absent"], "The human is not enrolled yet.");
    assert.deepEqual(admins, fresh ? [] : [humanId], fresh ? "No administrator exists: the operator enrolls first." : "The converted owner is the one administrator.");
    // Offline, a key is refused before any effect; a recovery of an unenrolled human is not_linked.
    const keyed = await command(currentCli, ["account", "enroll", humanId, "--input-stdin", "--idempotency-key", "installed-offline-enroll"], {}, enrollment);
    assert.equal(keyed.code, 1); assert.equal(keyed.stdout, "");
    assert.equal(keyed.stderr, `${JSON.stringify(mutationRefusal("idempotency_unavailable", "unavailable", 503))}\n`, "An offline key is refused.");
    assert.deepEqual(await refusal(currentCli, ["account", "recover", humanId, "--input-stdin"], {}, { newPassword: replacement }), notLinked, "An unenrolled human is not recovered.");
    assert.deepEqual(providerState(), unchanged.provider, "The refused requests wrote nothing.");
    const receipt = providerReceipt(await json(currentCli, ["account", "enroll", humanId, "--input-stdin"], {}, enrollment), humanId, "operator-first enrollment");
    assert.equal((await json(currentCli, ["account", "get", humanId])).account.enrollment, "active", "The human is enrolled.");
    assert.deepEqual(providerAuditSince(humanId, auditBefore), [provisioned(lock, receipt.revision)], "One audit row, by the operator under the lock, with the receipt's revision.");
    assert.deepEqual(roleState(), roles, "Enrollment grants no role."); assert.deepEqual(installationAdmins(), admins, "Enrollment makes no administrator.");
    assert.equal(accountState().records, unchanged.accounts.records, "Offline enrollment retains no record.");
    const enrolled = providerState();
    assert.deepEqual(await refusal(currentCli, ["account", "enroll", humanId, "--input-stdin"], {}, enrollment), subjectConflict, "An enrolled human is never enrolled again.");
    assert.deepEqual(providerState(), enrolled, "The second enrollment wrote nothing.");
    await json(currentCli, ["auth", "mode", "set", "token"]);
    assert.deepEqual(await refusal(currentCli, ["account", "get", humanId]), accountsNotEnabled("account.get"), "Account commands stay unavailable in token mode.");
    await assertNoProviderSecretLeak(`${fresh ? "fresh" : "upgraded"} operator-first enrollment`);
    providerEvidence.retired = { commands: ["auth provider enroll", "auth provider recover"], refusal: "invalid_input", storeTouched: false,
      remaining: ["auth provider status", "auth provider configure"], replacedBy: ["account enroll", "account recover"] };
    providerEvidence.operatorFirst = { lane: fresh ? "fresh" : "upgraded", adminsBefore: admins.length, by: "operator/local_lock", tokenMode: "accounts_not_enabled",
      offlineKey: "idempotency_unavailable", unenrolledRecovery: "not_linked", receipt: ["accountId", "revision"], audit: "authentication.provider.account_provisioned",
      grants: "unchanged", records: 0, again: "subject_conflict" };
  });
  if (!fresh) assert.equal(observe(db => db.prepare("SELECT status FROM principal_credentials WHERE id=?").get(revokedAfter.id).status), "revoked", "The upgrade already revoked it.");
  const repo = join(root, "project"); await mkdir(repo);
  await writeFile(join(repo, "package.json"), JSON.stringify({ scripts: { test: "node test.mjs", "test:hold": "node hold.mjs" } }));
  // Longer than any wait on it: only a cancel or an administrative stop ends it.
  await writeFile(join(repo, "hold.mjs"), "setTimeout(() => {}, 120_000);\n");
  await writeFile(join(repo, "test.mjs"), "console.log('finite test failure evidence');process.exitCode=2;\n");
  const gitEnv = { ...env, GIT_AUTHOR_NAME: "Fixture", GIT_AUTHOR_EMAIL: "fixture@invalid.test", GIT_COMMITTER_NAME: "Fixture", GIT_COMMITTER_EMAIL: "fixture@invalid.test" };
  for (const args of [["init", "-b", "main"], ["add", "."], ["commit", "-m", "finite fixture"]]) await bounded("git", args, { cwd: repo, env: gitEnv });
  await start();
  // Content written after the snapshot: the generic Knowledge command (D3-2b) writes it as the reserved operator through
  // the private socket, the key as its flag. The installation token in the environment is not read.
  const postUpgradeTask = await json(currentCli, ["knowledge", "create_task", "--json", JSON.stringify({ projectId: knowledge.id, title: "After upgrade", description: "Not in the old backup" }),
    "--idempotency-key", "post-upgrade"], installationEnv);
  assert.equal(postUpgradeTask.value.createdBy, OPERATOR, "The task written after the snapshot is the operator's.");
  // D3-3b: the project and its registration come from projects create through the private socket (the legacy POST
  // /api/projects is retired). `id` is the registration, which the legacy runtime tools name as their project.
  const added = await json(currentCli, ["projects", "create", "--name", "Finite verification", "--repository", repo, "--port", String(await freePort()), "--preset", "none"]);
  const project = { id: projectWithRegistration(added, "Finite verification"), projectId: added.project.projectId };
  await stop();
  const actions = ["projects:read", "tests:run", "profiles:select", "config:write", "logs:read", "storage:read", "capacity:read"];
  /**
   * D3-1c removes the old token issuers and the scoped runtime credential (rows 11.8, 11.10, 11.21 and 11.22): the
   * identity issue-agent-token, revoke-token, issue-runtime-credential and rotate-runtime-credential commands. Each is
   * refused as the removed identity command (D3-3b removed the whole command, create-knowledge-project included) before
   * any store is read, with the installation token in token mode, and nothing is written. Agent tokens come only from
   * account.token_issue and end only through account.token_revoke or account.disable; no duplicate path remains.
   */
  await step("removed-identity-credential-commands-refused", async () => {
    const delegations = () => observe(db => db.prepare("SELECT count(*) n FROM runtime_delegations").get().n);
    const unchanged = { authority: authorityState(), tokens: tokenState(), delegations: delegations() };
    const removed = {
      "issue-agent-token": ["--principal-id", oldAgent.id, "--label", "refused"],
      "revoke-token": ["--credential-id", oldAgentCredential.id],
      "issue-runtime-credential": ["--principal-id", oldAgent.id, "--label", "explicit diagnostics", "--projects-json", JSON.stringify([{ projectId: project.id, actions }])],
      "rotate-runtime-credential": ["--credential-id", oldAgentCredential.id, "--label", "refused", "--projects-json", JSON.stringify([{ projectId: project.id, actions }])],
    };
    for (const [name, args] of Object.entries(removed)) await identityRemoved(currentCli, ["identity", name, ...args], installationEnv);
    assert.deepEqual({ authority: authorityState(), tokens: tokenState(), delegations: delegations() }, unchanged, "The removed commands wrote no credential, grant or delegation.");
    tokenEvidence.removed = { identity: Object.keys(removed), refusal: "the removed identity command", remaining: [], actor: "installation token (token mode)",
      replacedBy: { "issue-agent-token": "account.token_issue", "revoke-token": "account.token_revoke", "issue-runtime-credential": "removed: the account token plus roles",
        "rotate-runtime-credential": "account.token_issue replaces the one token" }, written: false };
  });
  /**
   * D3-1b removes the old role writers and readers (rows 11.12 to 11.20 and 11.29 to 11.34): the identity Knowledge
   * grant, role, delegation and runtime-access commands and the provider knowledge-access and runtime-access commands.
   * Each is refused before any store is read, with the installation token in token mode (each identity command as the
   * removed identity command, D3-3b), and none is still advertised; nothing is written. No bridge turns a legacy privilege into a role: project roles come only from role.grant.
   */
  await step("removed-legacy-role-writers-refused", async () => {
    const unchanged = { authority: authorityState(), accounts: accountState(), roles: roleState(), delegations: observe(db => db.prepare("SELECT count(*) n FROM runtime_delegations").get().n) };
    const removedIdentity = {
      "grant-knowledge": ["--principal-id", oldAgent.id, "--project-id", knowledge.id, "--permissions", "knowledge:read"],
      "list-knowledge-grants": ["--principal-id", oldAgent.id],
      "revoke-knowledge-grant": ["--principal-id", oldAgent.id, "--project-id", knowledge.id],
      "set-knowledge-role": ["--principal-id", oldAgent.id, "--project-id", knowledge.id, "--role", "reader", "--expected-revision", "0"],
      "list-knowledge-roles": ["--principal-id", oldAgent.id],
      "revoke-knowledge-role": ["--principal-id", oldAgent.id, "--project-id", knowledge.id, "--expected-revision", "0"],
      "set-runtime-delegation": ["--principal-id", oldAgent.id, "--project-id", project.id, "--actions", actions.join(","), "--expected-revision", "0"],
      "revoke-runtime-delegation": ["--principal-id", oldAgent.id, "--project-id", project.id, "--expected-revision", "0"],
      "list-runtime-access": ["--principal-id", oldAgent.id],
    };
    for (const [name, args] of Object.entries(removedIdentity)) await identityRemoved(currentCli, ["identity", name, ...args], installationEnv);
    const removedProvider = [["knowledge-access", "list", "--principal-id", humanId], ["knowledge-access", "set", "--input-stdin"], ["knowledge-access", "revoke", "--input-stdin"],
      ["runtime-access", "list", "--principal-id", humanId], ["runtime-access", "set", "--input-stdin"], ["runtime-access", "revoke", "--input-stdin"]];
    for (const args of removedProvider) assert.equal((await refusal(currentCli, ["auth", "provider", ...args])).code, "invalid_input", `auth provider ${args.slice(0, 2).join(" ")} is removed`);
    const help = await command(currentCli, ["help"]), text = help.stdout + help.stderr;
    assert.equal(help.code, 0);
    for (const gone of ["knowledge-access list --principal-id", "runtime-access list --principal-id"]) assert(!text.includes(gone), `help no longer advertises ${gone}`);
    for (const present of ["  role ", "  admin-role "]) assert(text.includes(present), `help lists the${present}command`);
    assert.deepEqual({ authority: authorityState(), accounts: accountState(), roles: roleState(), delegations: observe(db => db.prepare("SELECT count(*) n FROM runtime_delegations").get().n) },
      unchanged, "The removed commands wrote nothing.");
    roleEvidence.removed = { identity: Object.keys(removedIdentity), provider: removedProvider.map(args => args.slice(0, 2).join(" ")), refusal: { identity: "the removed identity command", provider: "invalid_input" },
      remainingIdentity: [], help: "no removed command advertised; role and admin-role listed", actor: "installation token (token mode)", written: false, bridge: "none" };
  });
  /**
   * The runtime diagnostics. They ran over the removed MCP address with an agent's scoped runtime credential, which no
   * actor can issue any more; they now run as the installation in token mode (a change of actor, reported) on the
   * operations surfaces: the test run and its logs (D3-7), storage, runtime logs and the server limit (D3-8a).
   */
  await step("installation-token-mcp-runtime-diagnostics", async () => {
    await start();
    // D3-1e: the registration is found with project.list on the operations surface (D3-3b: under the project created
    // with it; its registration ID was the project ID of the released runtime tools).
    const listed = await bearerRead(installation.token)("project.list", { limit: 50 });
    assert.equal(listed.status, 200);
    assert(listed.body.items.some(item => item.projectId === project.projectId && item.registrations.some(entry => entry.registrationId === project.id)),
      "The finite registration is listed under its own project.");
    await mcpAddressRemoved("removed-address/token installation diagnostics", "token", installation.token, "installation");
    const presets = await bearerRead(installation.token)("test_preset.list", { registrationId: project.id });
    assert.equal(presets.status, 200);
    assert(presets.body.worktrees.some(tree => tree.worktreePath === repo && tree.presets.some(preset => preset.id === "node:test" && preset.enqueueable)));
    await installationTestRun("token", installation.token, { registrationId: project.id, worktreePath: repo, phase: "failed", evidence: "finite test failure evidence" });
    await installationSystem("token", installation.token, { registrationId: project.id, worktreePath: repo });
    await installationEvents("token", installation.token, { registrationId: project.id, worktreePath: repo });
    if (input.legacyLauncher) await legacyLauncher(installation.token);
    await stop();
    accountEvidence.runtimeDiagnostics = { actor: "installation", mode: "token", previously: "agent scoped runtime credential (retired with owner sponsorship)" };
  });
  /**
   * Two agents made the supported way while the controller is stopped: the operator creates each with account.create
   * and issues each its one token with account.token_issue (D3-1c), both under the controller lock (local_lock) while
   * better-auth is selected, then selects token mode again. An explicit label, the default label and, for the upgraded
   * lane's existing agent, an expiry. Neither new agent gets a grant of any kind: no raw insert, no legacy grant
   * (removed in D3-1b) and no token-mode role exception. The disposable agent serves the invalidation step; the role
   * agent serves the role case, where only role.grant gives it authority, and then the token lifecycle.
   */
  const { disposable, roleAgent, renewed } = await step("operator-created-agents-with-account-tokens", async () => {
    await json(currentCli, ["auth", "mode", "set", "better-auth"]);
    const lock = { actor: OPERATOR, method: "local_lock" }, created = {};
    for (const name of ["disposable", "role"]) {
      const agent = (await json(currentCli, ["account", "create", "agent"])).account;
      assert.deepEqual(agent, newAccount(agent.accountId, "agent"));
      assert.deepEqual(accountAudit(agent.accountId), [{ event: "account.created", actor: OPERATOR, kind: "agent", method: "local_lock", changed: null, revokedTokens: null, reclaimedSessions: null }]);
      created[name] = agent.accountId;
    }
    const token = delivered(await json(currentCli, ["account", "token-issue", created.disposable, "--label", "disposable"]), created.disposable);
    const roleToken = delivered(await json(currentCli, ["account", "token-issue", created.role]), created.role);
    assert.deepEqual(await tokenSummaries(created.disposable), [tokenSummary(token.id, "disposable", "active")]);
    assert.deepEqual(await tokenSummaries(created.role), [tokenSummary(roleToken.id, "Agent token", "active")], "A token issued without a label carries the default label.");
    assert.deepEqual(tokenAudit(created.disposable), [tokenIssued(lock, token.id, 0)]); assert.deepEqual(tokenAudit(created.role), [tokenIssued(lock, roleToken.id, 0)]);
    // The upgraded lane's agent lost every credential in the upgrade; the operator issues its new one with an expiry.
    let renewed = null;
    if (!fresh) {
      const expiresAt = new Date(Date.now() + 30 * 86_400_000).toISOString();
      renewed = delivered(await json(currentCli, ["account", "token-issue", oldAgent.id, "--label", "after upgrade", "--expires-at", expiresAt]), oldAgent.id, expiresAt);
      assert.deepEqual(activeCredentials(oldAgent.id), [renewed.id], "The upgraded agent holds exactly its new token.");
      assert.deepEqual((await tokenSummaries(oldAgent.id)).find(entry => entry.tokenId === renewed.id), tokenSummary(renewed.id, "after upgrade", "active", expiresAt));
      assert.deepEqual(tokenAudit(oldAgent.id), [tokenIssued(lock, renewed.id, 0, expiresAt)], "The upgrade had already revoked every earlier token: the issue replaced none.");
    }
    await json(currentCli, ["auth", "mode", "set", "token"]);
    for (const id of Object.values(created)) {
      assert.deepEqual(accountGrantRows(id), [], "A new agent holds no account grant.");
      assert.equal(observe(db => db.prepare("SELECT count(*) n FROM knowledge_project_grants WHERE principal_id=?").get(id).n), 0, "A new agent holds no legacy grant.");
    }
    tokenEvidence.issuedOffline = { by: "operator/local_lock", mode: "better-auth, then token again", labels: ["explicit", "default 'Agent token'"],
      expiry: fresh ? "not exercised in this lane" : "upgraded agent, 30 days", replaced: 0, audit: "account.token_issued per issue" };
    return { disposable: { id: created.disposable, token }, roleAgent: { id: created.role, token: roleToken.token, credentialId: roleToken.id }, renewed };
  });
  /**
   * D3-1c, dispositions point 16 (OPEN-19), in both lanes: the account tokens just issued in better-auth (the lane
   * agent's one token: the fresh lane's seeded token or the upgraded agent's renewed one, and the two new agents'
   * tokens) are refused on every path once token mode runs, with no credential use recorded, while the installation
   * token keeps its access. Back in better-auth the lane agent's token authenticates again, and since the token reset
   * and the grant reset are separate it confers nothing: the legacy re-grant (identity grant-knowledge) is removed in
   * D3-1b, and authority comes back only through role.grant. Token mode is selected again for the next step.
   */
  await step("account-tokens-refused-in-token-mode-and-agent-denied-without-grant-in-better-auth", async () => {
    const lane = fresh ? oldAgentCredential : renewed;
    const tokens = [{ id: lane.id, token: lane.token, accountId: oldAgent.id }, { id: disposable.token.id, token: disposable.token.token, accountId: disposable.id },
      { id: roleAgent.credentialId, token: roleAgent.token, accountId: roleAgent.id }];
    assert.equal((await json(currentCli, ["auth", "status"])).configuredMode, "token", "The operator selected token mode again after the issues.");
    let tokenMode, betterAuth;
    await start();
    try { tokenMode = await tokenModeRefusesAccountTokens(tokens, installation.token, `${fresh ? "fresh" : "upgraded"} account tokens`); } finally { await stop(); }
    await json(currentCli, ["auth", "mode", "set", "better-auth"]); await start();
    try { betterAuth = await betterAuthAgentWithoutGrant(tokens[0], `${fresh ? "fresh seeded" : "upgraded renewed"} agent token`); } finally { await stop(); }
    await json(currentCli, ["auth", "mode", "set", "token"]);
    tokenEvidence.modeBoundary.push({ label: fresh ? "fresh" : "upgraded", tokenMode, betterAuth });
    if (!fresh) currentAgentCredential = renewed;
  });
  await step("project-registration-writes-installed-on-every-surface", () => projectMutationsInstalled({ installationToken: installation.token, agentToken: roleAgent.token }));
  const projectTransferEvidence = await step("project-transfer-between-two-installations", projectTransfersInstalled);
  roleFixture = { projectId: knowledge.id, neighbourId: neighbourKnowledge.id, agent: roleAgent, otherAgentId: oldAgent.id, usage: credentialUsage(roleAgent.id), offlineRevision: null };
  assert.deepEqual(roleFixture.usage.map(row => [row.id, row.status]), [[roleAgent.credentialId, "active"]], "The role agent holds exactly its one ordinary token.");
  await step("protected-rbac-selection-and-real-restart", async () => {
    await json(currentCli, ["auth", "mode", "set", "better-auth"]); await operationOffline("better-auth"); await start();
    assert.equal((await json(currentCli, ["auth", "status"])).activeMode, "better-auth");
  });
  const browser = cookieJar();
  await step("public-packaged-login-and-transport-denial-matrix", async () => {
    assert.deepEqual((await browser.call("/api/auth/status")).body, { mode: "better-auth", loginAvailable: true });
    const login = await browser.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password }); assert.equal(login.status, 200);
    assert(!JSON.stringify(login.body).match(/token|password|hash/i));
    const description = await browser.call("/api/operations/session.describe", {});
    assert.equal(description.status, 200); assert.deepEqual(description.body.actor, { kind: "human", accountId: humanId });
    assert.equal(description.body.mode, "better-auth"); assert.equal(description.body.listener, "api");
    const invalidCookie = await browser.call("/api/operations/session.describe", {}, { Cookie: "__Secure-wtc.session_token=invalid" });
    assert.equal(invalidCookie.status, 401); assert.equal(invalidCookie.body.error.reason, "invalid_credential");
    const wrongOrigin = await browser.call("/api/operations/session.describe", {}, { Origin: "https://wrong.invalid" });
    assert.equal(wrongOrigin.status, 403); assert.deepEqual(wrongOrigin.body, operationRefusal("origin_forbidden", "forbidden", 403, "none"));
    matrixCell("api-cookie", "better-auth", "human", "api", "invalid_credential", "public-packaged-login-and-transport-denial-matrix");
    assert.equal((await browser.call("/api/operations/session.describe", {}, { Authorization: `Bearer ${installation.token}` })).body.error.reason, "mixed_credentials");
    await operationApi("better-auth", currentAgentCredential.token); await operationSocket("better-auth", currentAgentCredential.token);
    await projectReadsAsHuman(browser, humanId, currentAgentCredential.token);
    await accountsAsHuman(browser, humanId);
    const session = await browser.call("/api/auth/get-session"); assert.equal(session.body.principal.id, humanId);
    // D3-1e (#28): the session lists projects through project.list; the removed client routes refuse even this live session.
    assert.equal((await browser.call("/api/operations/project.list", {})).status, 200);
    await retiredClientRoutes("api-cookie/better-auth", "better-auth", "provider_session", cookieRouteCall(browser));
    // D3-3b: in better-auth the installation bearer is the fixed refusal of a credential of another mode, before the retirement.
    await retiredClientRoutes("api-installation-bearer/better-auth", "better-auth", "installation_token", plainRouteCall(installation.token));
    assert.equal((await browser.call("/api/auth/get-session")).body.principal.id, humanId, "The removed routes leave the session signed in.");
    for (const path of ["/api/backups", "/api/identity/bootstrap", "/api/dev-vault", "/api/auth/sign-up/email", "/api/auth/revoke-sessions"]) assert.equal((await browser.call(path, {})).status, 401);
    assert.equal((await browser.call("/api/auth/get-session", undefined, { Authorization: `Bearer ${installation.token}`, "X-Worktree-Switcher-Token": installation.token })).status, 401);
  });
  /**
   * D3-1b with the real role operations. A new provider session of the one human (a fresh login for the role mutations)
   * administers the admin role and then the project role of the operator-created agent; the operator acts through the
   * connected CLI. Only public operations change a role here: no grant row is written by the fixture.
   */
  const roleAdmin = cookieJar();
  await step("roles-first-admin-last-admin-and-aba", async () => {
    const login = await roleAdmin.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password }); assert.equal(login.status, 200);
    const described = await roleAdmin.call("/api/operations/session.describe", {});
    assert.deepEqual([described.body.actor, described.body.freshLogin.state], [{ kind: "human", accountId: humanId }, "satisfied"]);
    await rolesAdmin(roleAdmin, humanId);
  });
  await step("roles-agent-grant-authorized-write-replay-revoke-and-scoped-reads", () => rolesAgent(roleAdmin, humanId));
  /**
   * D3-2b, the Knowledge content operations under real authority: a new provider session of the one human (the role
   * steps left an admin in both lanes), the role agent, which holds no role here, and the operator through the connected
   * CLI. The admin grants the agent the operator role on one project and later switches it to reader; the agent writes
   * with a key and its replays release no second effect, cannot approve its own memory, and sees neither the neighbour
   * project nor anything after the revoke. The human approves on a fresh login and the operator approves through the
   * socket. Only public operations change a role here.
   */
  const knowledgeAdmin = cookieJar();
  await step("knowledge-agent-human-and-operator-authority", async () => {
    const login = await knowledgeAdmin.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password }); assert.equal(login.status, 200);
    const described = await knowledgeAdmin.call("/api/operations/session.describe", {});
    assert.deepEqual([described.body.actor, described.body.freshLogin.state], [{ kind: "human", accountId: humanId }, "satisfied"]);
    assert(accountGrantRows(humanId).some(grant => grant.role === "admin" && grant.scope_kind === "installation"), "The human holds the installation admin role.");
    await knowledgeChecks.agentHumanAndOperator("api/better-auth knowledge content", { admin: knowledgeAdmin, humanId, agent: roleFixture.agent, projectId: roleFixture.projectId,
      neighbourId: roleFixture.neighbourId, usage: roleFixture.usage, baseline });
  });
  /**
   * D3-1c with the real token operations: a new provider session of the one human (a fresh login for the token
   * mutations, which the role steps left an admin in both lanes) and the operator through the connected CLI. Only public
   * operations issue or revoke a token here: no credential row is written by the fixture.
   */
  const tokenAdmin = cookieJar();
  await step("account-token-delivery-loss-repair-revocation-and-no-leak", async () => {
    const login = await tokenAdmin.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password }); assert.equal(login.status, 200);
    const described = await tokenAdmin.call("/api/operations/session.describe", {});
    assert.deepEqual([described.body.actor, described.body.freshLogin.state], [{ kind: "human", accountId: humanId }, "satisfied"]);
    assert(accountGrantRows(humanId).some(grant => grant.role === "admin" && grant.scope_kind === "installation"), "The human holds the installation admin role.");
    await tokenLifecycle(tokenAdmin, humanId);
  });
  // The knowledge-only agent credential in use (the seeded one in the fresh lane, the new one after an upgrade).
  await step("knowledge-credential-ceiling-does-not-gain-new-delegation", async () => {
    // The agent's token opens /mcp/operations alone; project.list of the same credential releases nothing (no role).
    await mcpAddressRemoved("removed-address/better-auth agent", "better-auth", currentAgentCredential.token, "agent", [installation.token]);
    // D3-2b, D3-2c and D3-3b: nor any former Knowledge operation, by route or by address.
    await knowledgeChecks.legacySurface("removed-address/better-auth agent", { secret: currentAgentCredential.token, call: legacyKnowledgeCall(currentAgentCredential.token), authority: "agent", projectId: knowledge.id });
    assert.deepEqual(await bearerRead(currentAgentCredential.token)("project.list", { limit: 50 }), { status: 200, body: { items: [], nextCursor: null } });
  });
  // The human admin of the token step stays signed in: the provider limits sign-ins, so no further login here.
  await step("test-run-roles-cancel-takeover-and-queue", () => testRunRoles(tokenAdmin, { registrationId: project.id, projectId: project.projectId, worktreePath: repo }));
  await step("remote-verification-by-role-with-an-installed-worker", () => remoteVerificationRoles(tokenAdmin, { roleless: currentAgentCredential.token, installationToken: installation.token }));
  /**
   * The legacy stdio launcher and client configuration shapes, with `token` (the installation token in token mode,
   * since the scoped runtime credential it used is retired with owner sponsorship). Its own step, inside the diagnostics.
   */
  async function legacyLauncher(token) {
    return step("real-legacy-stdio-proxy-and-client-config-shapes", async () => {
      const launcher = await readFile(input.legacyLauncher, "utf8"); assert.equal(digest(launcher), input.legacyLauncherSha256);
      assert(launcher.includes("WORKTREE_SWITCHER_MCP_TOKEN="));
      const fixtureLauncher = join(root, "legacy-launcher"), secrets = join(root, "fixture-secrets.env"), headers = join(root, "fixture.headers");
      await writeFile(fixtureLauncher, launcher.replaceAll("http://127.0.0.1:47832/mcp", mcpURL), { mode: 0o700 });
      await writeFile(secrets, `WORKTREE_SWITCHER_MCP_TOKEN=${token}\n`, { mode: 0o600 });
      const { StdioClientTransport } = await import(pathToFileURL(join(sdk, "client/stdio.js")));
      const proxy = new Client({ name: "legacy-stdio-client", version: "1" }); clients.push(proxy);
      const transport = new StdioClientTransport({ command: "sh", args: [fixtureLauncher], env: { ...env,
        AGENT_MCP_SECRETS_FILE: secrets, WORKTREE_SWITCHER_MCP_HEADER_FILE: headers, BROWSER: "false",
        npm_config_cache: join(root, "proxy-npm-cache"), npm_config_userconfig: join(root, "empty-npmrc"), npm_config_globalconfig: join(root, "empty-global-npmrc") }, stderr: "pipe" });
      await proxy.connect(transport);
      // The frozen launcher works once its address is /mcp/operations; the former tool names have no alias there.
      assert((await proxy.listTools()).tools.some(tool => tool.name === "session_describe"));
      for (const name of ["submit_remote_verification", "get_remote_verification", "list_projects", "get_test_queue", "get_server_capacity", "dev_vault"]) {
        const removed = await proxy.callTool({ name, arguments: {} });
        assert.deepEqual([removed.isError, removed.structuredContent], [true, operationRefusal("operation_not_found", "not_found", 404, "none")]);
      }
      const config = { claude: { mcpServers: { "worktree-switcher": { command: fixtureLauncher } } },
        opencode: { mcp: { "worktree-switcher": { type: "local", command: [fixtureLauncher] } } },
        codex: `[mcp_servers.worktree-switcher]\ncommand = ${JSON.stringify(fixtureLauncher)}\n` };
      assert(!JSON.stringify(config).includes(token));
      await proxy.close(); clients.splice(clients.indexOf(proxy), 1);
      assert.equal((await readFile(headers, "utf8")).trim(), `Authorization: Bearer ${token}`);
    });
  }
  /**
   * D3-1a credential invalidation, reported as a change of actor: the protected identity revoke of a runtime credential
   * (an owner action) is replaced by the operator's account.disable of the disposable agent while its MCP client is
   * connected. The connected client, the API and MCP then refuse its token; the keyed disable replays
   * on the CLI and the raw socket, and a new key changes nothing.
   */
  await step("operator-disables-connected-agent-invalidation-and-replay", async () => {
    const secret = disposable.token.token, { Client, StreamableHTTPClientTransport } = operationsSdk;
    const connected = new Client({ name: "installed-disposable-agent", version: "1" }); clients.push(connected);
    await connected.connect(new StreamableHTTPClientTransport(new URL(mcpURL), { requestInit: { headers: { Authorization: `Bearer ${secret}` } } }));
    const described = await connected.callTool({ name: "session_describe", arguments: {} });
    assert(!described.isError); assert.equal(described.structuredContent.actor.kind, "agent"); assert.equal(described.structuredContent.actor.accountId, disposable.id);
    assert.deepEqual((await connected.listTools()).tools.map(tool => tool.name), OPERATION_TOOLS, "A better-auth agent lists no account, role or approval tool.");
    const detail = await json(currentCli, ["account", "get", disposable.id]);
    assert.deepEqual(detail.account.tokens.map(token => ({ tokenId: token.tokenId, label: token.label, status: token.status })),
      [{ tokenId: disposable.token.id, label: "disposable", status: "active" }]);
    assert.deepEqual(detail.account.roles, NO_ROLES, "The legacy Knowledge grant is no account role.");
    assert(!JSON.stringify(detail).includes(secret), "The account read carries no token secret.");
    const key = "installed-operator-disable-connected-agent", args = ["account", "disable", disposable.id, "--idempotency-key", key];
    const disabled = await json(currentCli, args);
    assert.deepEqual(disabled, disabledResult(disposable.id, "agent", true, 1));
    await assert.rejects(connected.callTool({ name: "session_describe", arguments: {} }), "The connected client loses its authority.");
    await connected.close().catch(() => {}); clients.splice(clients.indexOf(connected), 1);
    const api = await fetch(endpoint + "/api/operations/session.describe", { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Bearer ${secret}` }, body: "{}" });
    assert.equal(api.status, 401); assert.deepEqual(await api.json(), operationRefusal("invalid_credential"));
    await credentialRejected(mcpURL, secret, "invalid_credential"); await knowledgeRouteRetired(secret, knowledge.id);
    assert.equal(observe(db => db.prepare("SELECT status FROM principal_credentials WHERE id=?").get(disposable.token.id).status), "revoked");
    assert.deepEqual(await json(currentCli, args), disabled, "The connected CLI replays its keyed disable.");
    assert.deepEqual(await socketOperation("account.disable", { accountId: disposable.id }, { "Idempotency-Key": key }), { status: 200, body: disabled }, "The socket replays it.");
    assert.deepEqual(await json(currentCli, ["account", "disable", disposable.id, "--idempotency-key", `${key}-again`]), disabledResult(disposable.id, "agent", false, 0), "A new key changes nothing.");
    assert.deepEqual(accountAudit(disposable.id), createdThenDisabled("agent", { actor: OPERATOR, method: "local_lock" }, { actor: OPERATOR, method: "local_socket" }, { revokedTokens: 1 }));
    assert.deepEqual(accountRecords().filter(record => record.key.startsWith(key)),
      [{ key, principal: OPERATOR, state: "completed" }, { key: `${key}-again`, principal: OPERATOR, state: "completed" }]);
    // The installation token never authenticates over MCP in better-auth mode.
    await credentialRejected(mcpURL, installation.token, "installation_token_in_account_mode");
    accountEvidence.invalidation = { actor: "operator (CLI through the private socket)", replaced: "identity revoke-token of a runtime credential by the retired owner (removed in D3-1c)",
      target: "disposable agent created by account.create", connectedClient: "rejected", api: "invalid_credential", mcp: "invalid_credential", removedMcpAddress: 410, knowledge: "invalid_credential",
      revokedTokens: 1, replay: ["cli", "socket"], newKeyChanged: false };
  });
  await step("logout-and-ordinary-restart", async () => {
    const old = browser.cookies.get("__Secure-wtc.session_token"); await browser.call("/api/auth/sign-out", {});
    const signedOut = await browser.call("/api/operations/session.describe", {}, { Cookie: `__Secure-wtc.session_token=${old}` });
    assert.equal(signedOut.status, 401); assert.deepEqual(signedOut.body, operationRefusal("invalid_credential"));
    assert.equal((await browser.call("/api/auth/get-session", undefined, { Cookie: `__Secure-wtc.session_token=${old}` })).body.authenticated, false);
    await stop(); await start(); assert.equal((await cookieJar().call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password })).status, 200); await stop();
  });
  /**
   * D3-1d with the real provider operations on the running controller, in better-auth. The provider limits password
   * sign-ins to five a minute per client, in memory: each controller run below signs in at most four times.
   *
   * 1. A freshly signed-in human administrator (the role steps left the one human an admin in both lanes) creates a
   *    second human and enrolls it over the API with a key: exactly the receipt; the same key and input replay it, a
   *    changed password under that key is idempotency_conflict, an unkeyed second enrollment subject_conflict, and
   *    another human cannot take the (normalized) address: email_in_use. The admin then recovers the second human
   *    with a key: the receipt, its replay, idempotency_conflict for a changed password and for an explicit
   *    `factors: "preserve"` (another request although it names the default). The second human's session ends, its
   *    old password no longer signs in and the new one does. Each change is audited with the admin as author
   *    (provider_session) and the receipt's revision; each record is the admin's; no grant changes.
   * 2. The admin recovers its own account: the change commits and ends every session of the account, so the answer
   *    is a refusal with effect committed, never the receipt. The admin's cookie and an earlier cookie of the same
   *    human are refused. After a restart, the new password signs in and the same key and input replay the receipt of
   *    the committed change, which ran once; the admin keeps its role.
   * 3. The local operator recovers the last administrator through the connected CLI with a key: the receipt, its
   *    replay on the CLI and the raw socket, idempotency_conflict for a changed password on both; the audit names the
   *    operator by local_socket. The admin's session ends; the new password signs in and the admin keeps its role.
   */
  /** The sessions this step leaves signed in, for the event streams: the provider limits sign-ins. */
  const signedIn = { admin: cookieJar(), reader: { jar: cookieJar(), accountId: null } };
  await step("account-enroll-recover-admin-api-session-loss-and-operator-last-admin-recovery", async () => {
    const roles = roleState(), conflict = { status: 409, body: idempotencyConflict };
    const signIn = (jar, email, secret) => jar.call("/api/auth/sign-in/email", { email, password: secret });
    const describe = jar => jar.call("/api/operations/session.describe", {});
    const lost = { status: 401, body: operationRefusal("invalid_credential") };
    const secondPassword = fixturePassword(), secondReplacement = fixturePassword(), changedPassword = fixturePassword();
    const selfPassword = fixturePassword(), lastAdminPassword = fixturePassword();
    let secondId, thirdId, enrollReceipt, recoverReceipt, selfRevision, selfRefusal, lastReceipt;
    await start();
    try {
      const admin = cookieJar();
      assert.equal((await signIn(admin, HUMAN_EMAIL, humanPassword)).status, 200);
      const described = await describe(admin);
      assert.deepEqual([described.body.actor, described.body.freshLogin.state], [{ kind: "human", accountId: humanId }, "satisfied"]);
      assert.deepEqual(installationAdmins(), [humanId], "The one human is the last installation administrator.");
      assert.equal((await describe(tokenAdmin)).status, 200, "An earlier session of the same human is still live.");
      const human = { actor: humanId, method: "provider_session" };
      const call = (id, input, key) => admin.call(`/api/operations/${id}`, input, key ? { "Idempotency-Key": key } : {});
      // 1. Enrollment of a new human by the admin.
      const created = await call("account.create", { kind: "human" }, "installed-cookie-human-for-enrollment");
      assert.equal(created.status, 200); secondId = created.body.account.accountId;
      assert.deepEqual(created.body, { account: newAccount(secondId, "human") });
      const enrollInput = { accountId: secondId, email: SECOND_EMAIL, name: "Second human", password: secondPassword }, enrollKey = "installed-cookie-account-enroll";
      const enrolled = await call("account.enroll", enrollInput, enrollKey);
      assert.equal(enrolled.status, 200, "The admin enrolls the new human."); enrollReceipt = providerReceipt(enrolled.body, secondId, "api-cookie enroll");
      assert.deepEqual(await call("account.enroll", enrollInput, enrollKey), enrolled, "The keyed enrollment replays exactly its receipt.");
      assert.deepEqual(await call("account.enroll", { ...enrollInput, password: changedPassword }, enrollKey), conflict, "A changed password under the same key is another request.");
      const enrolledState = providerState();
      assert.deepEqual(await call("account.enroll", enrollInput), { status: 409, body: subjectConflict }, "An enrolled human is never enrolled again.");
      thirdId = (await call("account.create", { kind: "human" })).body.account.accountId;
      assert.deepEqual(await call("account.enroll", { accountId: thirdId, email: " SECOND@Fixture.Invalid ", name: "Refused enrollment", password: matrixPassword }),
        { status: 409, body: emailInUse }, "The trimmed, lowercased address is already in use.");
      assert.deepEqual(providerState(), enrolledState, "The refused enrollments wrote nothing.");
      assert.deepEqual((await call("account.get", { accountId: secondId })).body.account, { ...accountDetail(secondId, "human"), enrollment: "active" },
        "The new human is enrolled, with no role.");
      assert.equal((await call("account.get", { accountId: thirdId })).body.account.enrollment, "absent");
      assert.deepEqual(providerAudit(secondId), [provisioned(human, enrollReceipt.revision)], "The enrollment is audited as the admin's, with the receipt's revision.");
      assert.deepEqual(providerAudit(thirdId), [], "A refused enrollment is not audited.");
      // The second human signs in, then the admin recovers it.
      const second = cookieJar();
      assert.equal((await signIn(second, SECOND_EMAIL, secondPassword)).status, 200);
      assert.deepEqual((await describe(second)).body.actor, { kind: "human", accountId: secondId });
      const recoverInput = { accountId: secondId, newPassword: secondReplacement }, recoverKey = "installed-cookie-account-recover";
      const recovered = await call("account.recover", recoverInput, recoverKey);
      assert.equal(recovered.status, 200, "The admin recovers the second human."); recoverReceipt = providerReceipt(recovered.body, secondId, "api-cookie recover");
      assert.notEqual(recoverReceipt.revision, enrollReceipt.revision, "Each change has its own revision.");
      assert.deepEqual(await call("account.recover", recoverInput, recoverKey), recovered, "The keyed recovery replays exactly its receipt.");
      assert.deepEqual(await call("account.recover", { ...recoverInput, newPassword: changedPassword }, recoverKey), conflict, "A changed password under the same key is another request.");
      assert.deepEqual(await call("account.recover", { ...recoverInput, factors: "preserve" }, recoverKey), conflict, "Naming the default factor choice is another request.");
      assert.deepEqual(await describe(second), lost, "The recovery ended the second human's session.");
      assert.deepEqual(providerAudit(secondId), [provisioned(human, enrollReceipt.revision), ...recoveredRows(human, recoverReceipt.revision)], "The recovery ran once, as the admin's.");
      assert.equal((await signIn(cookieJar(), SECOND_EMAIL, secondPassword)).status, 401, "The old password no longer signs in.");
      assert.equal((await signIn(signedIn.reader.jar, SECOND_EMAIL, secondReplacement)).status, 200, "The new password signs in."); signedIn.reader.accountId = secondId;
      assert.deepEqual(accountRecords().filter(record => [enrollKey, recoverKey].includes(record.key)),
        [{ key: enrollKey, principal: `account:${humanId}`, state: "completed" }, { key: recoverKey, principal: `account:${humanId}`, state: "completed" }]);
      assert.deepEqual(accountGrantRows(secondId), [], "The enrolled and recovered human holds no grant.");
      // 2. The admin recovers its own account: committed, the session gone.
      const selfInput = { accountId: humanId, newPassword: selfPassword }, selfKey = "installed-cookie-account-recover-self", selfBefore = providerAudit(humanId);
      const self = await call("account.recover", selfInput, selfKey);
      assert.equal(self.status, 401, "The release finds the admin's session gone.");
      assert.deepEqual([self.body.error.category, self.body.error.status, self.body.error.effect], ["unauthenticated", 401, "committed"], "The refusal states that the change committed.");
      assert(["credential_no_longer_valid", "invalid_credential"].includes(self.body.error.reason), "The refusal names the lost credential.");
      assert.deepEqual(Object.keys(self.body), ["error"], "The refusal carries no receipt.");
      selfRefusal = { category: self.body.error.category, reason: self.body.error.reason, retry: self.body.error.retry, effect: self.body.error.effect };
      const selfRows = providerAuditSince(humanId, selfBefore);
      assert.equal(selfRows.length, 1, "The self-recovery committed once."); selfRevision = selfRows[0].revision;
      assert.deepEqual(selfRows, recoveredRows(human, selfRevision), "It is audited as the admin's own change.");
      assert.deepEqual(await describe(admin), lost, "The admin's own cookie is refused.");
      assert.deepEqual(await describe(tokenAdmin), lost, "An earlier cookie of the same human is refused.");
    } finally { await stop(); }
    await start();
    try {
      const renewed = cookieJar();
      assert.equal((await signIn(renewed, HUMAN_EMAIL, humanPassword)).status, 401, "The admin's old password no longer signs in.");
      assert.equal((await signIn(renewed, HUMAN_EMAIL, selfPassword)).status, 200, "The admin's new password signs in.");
      humanPassword = selfPassword;
      const selfInput = { accountId: humanId, newPassword: selfPassword }, selfKey = "installed-cookie-account-recover-self";
      const auditBefore = providerAudit(humanId);
      assert.deepEqual(await renewed.call("/api/operations/account.recover", selfInput, { "Idempotency-Key": selfKey }), { status: 200, body: { accountId: humanId, revision: selfRevision } },
        "The same principal, key and input replay the receipt of the committed change.");
      assert.deepEqual(providerAudit(humanId), auditBefore, "The replay ran nothing again."); assert.equal((await describe(renewed)).status, 200, "The replay ended no session.");
      const listed = await renewed.call("/api/operations/account.list", {}); assert.equal(listed.status, 200, "The recovered admin keeps its role."); assertAccountList("api-cookie/better-auth recovered admin", listed.body);
      // 3. The operator recovers the last administrator through the connected CLI.
      assert.deepEqual(installationAdmins(), [humanId], "The recovered human is still the last administrator.");
      const lastBody = { newPassword: lastAdminPassword }, lastKey = "installed-operator-recover-last-admin", lastArgs = ["account", "recover", humanId, "--input-stdin", "--idempotency-key", lastKey];
      const socket = { actor: OPERATOR, method: "local_socket" }, lastBefore = providerAudit(humanId);
      lastReceipt = providerReceipt(await json(currentCli, lastArgs, {}, lastBody), humanId, "operator last-admin recovery");
      assert.deepEqual(await json(currentCli, lastArgs, {}, lastBody), lastReceipt, "The connected CLI replays its keyed recovery.");
      assert.deepEqual(await socketOperation("account.recover", { accountId: humanId, ...lastBody }, { "Idempotency-Key": lastKey }), { status: 200, body: lastReceipt }, "The socket replays it.");
      assert.deepEqual(await refusal(currentCli, lastArgs, {}, { newPassword: changedPassword }), idempotencyConflict, "A changed password under the same key is another request (CLI).");
      assert.deepEqual(await socketOperation("account.recover", { accountId: humanId, newPassword: changedPassword }, { "Idempotency-Key": lastKey }), conflict, "... and on the socket.");
      assert.deepEqual(providerAuditSince(humanId, lastBefore), recoveredRows(socket, lastReceipt.revision), "One recovery, by the operator on the socket.");
      assert.deepEqual(accountRecords().filter(record => record.key === lastKey), [{ key: lastKey, principal: OPERATOR, state: "completed" }]);
      assert.deepEqual(await describe(renewed), lost, "The last administrator's session ended with the recovery.");
      const after = signedIn.admin;
      assert.equal((await signIn(after, HUMAN_EMAIL, selfPassword)).status, 401, "The replaced password no longer signs in.");
      assert.equal((await signIn(after, HUMAN_EMAIL, lastAdminPassword)).status, 200, "The operator's new password signs in.");
      humanPassword = lastAdminPassword;
      assert.equal((await after.call("/api/operations/account.list", {})).status, 200, "The last administrator keeps its role.");
      assert.deepEqual(installationAdmins(), [humanId]);
    } finally { await stop(); }
    assert.deepEqual(roleState(), roles, "No enrollment or recovery granted or revoked a role.");
    await assertNoProviderSecretLeak("admin API, self-recovery and operator last-admin recovery");
    providerEvidence.admin = { by: "human admin/provider_session (fresh login)", enrolled: "new human", receipt: ["accountId", "revision"], replay: "receipt",
      conflict: "idempotency_conflict (changed password; explicit factors preserve)", again: "subject_conflict", address: "email_in_use (trimmed, lowercased)",
      recovered: true, sessionEnded: true, oldPasswordRefused: true, newPasswordSignsIn: true, audit: "author and revision per change", records: 2, grants: "unchanged" };
    providerEvidence.selfRecovery = { refusal: selfRefusal, committedOnce: true, ownCookie: "invalid_credential", earlierCookie: "invalid_credential",
      replayAfterNewSignIn: "the committed receipt, nothing run again", roleKept: true };
    providerEvidence.lastAdmin = { by: "operator/local_socket (connected CLI)", admins: 1, replay: ["cli", "socket"], conflict: "idempotency_conflict (cli, socket)",
      sessionEnded: true, newPasswordSignsIn: true, roleKept: true, receiptRevision: REVISION_HEX.test(lastReceipt.revision) };
  });
  await step("event-stream-by-account-with-hidden-project-and-revoked-token", async () => {
    await start();
    try {
      await accountEvents(signedIn, { visible: { projectId: project.projectId, registrationId: project.id, worktreePath: repo },
        hidden: { registrationId: repositories.neighbourRegistration, worktreePath: repositories.neighbour } });
    } finally { await stop(); }
  });
  await step("vault-by-role-and-key-recovery-through-a-restart", () => vaultRoles(signedIn, { projectId: project.projectId, registrationId: project.id }));
  await step("export-schedule-by-role-and-its-suspension", () => userBackupRoles(signedIn, project.projectId));
  await step("installation-backup-by-permission-and-network-policy", () => backupRoles(signedIn, oldBackup ? RELEASED_COPY_KEY : null));
  await step("installed-public-integrated-totp-replay-and-durable-budget", async () => {
    await start(); const enrollment = cookieJar();
    assert.equal((await enrollment.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password: humanPassword })).body.authenticated, true);
    const enabled = await enrollment.call("/api/auth/two-factor/enable", { password: humanPassword }); assert.equal(enabled.status, 200);
    const url = new URL(enabled.body.totpURI); secretValues.add(enabled.body.totpURI);
    let bits = ""; for (const char of url.searchParams.get("secret").toUpperCase().replace(/=+$/, "")) bits += "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567".indexOf(char).toString(2).padStart(5, "0");
    const key = Buffer.from(bits.match(/.{8}/g).map(byte => Number.parseInt(byte, 2)));
    const code = (offset = 0) => { const counter = Buffer.alloc(8); counter.writeBigUInt64BE(BigInt(Math.floor(Date.now()/30_000)+offset));
      const hash = createHmac("sha1", key).update(counter).digest(); return String((hash.readUInt32BE(hash.at(-1)&15)&0x7fffffff)%1_000_000).padStart(6,"0"); };
    const used = code(), enrolledStep = Math.floor(Date.now()/30_000);
    assert.equal((await enrollment.call("/api/auth/two-factor/verify-totp", { code: used })).status, 200);
    const one = cookieJar(); assert.equal((await one.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password: humanPassword })).body.outcome, "challenge");
    assert.equal((await one.call("/api/auth/two-factor/verify-totp", { code: used })).status, 401, "Enrollment-code replay must be rejected.");
    // Better Auth also limits this native endpoint to three requests per 10 seconds.
    // A nearby TOTP step boundary alone may leave that independent window full.
    const nativeWindowEnds = Date.now() + 11_000;
    await wait(() => Math.floor(Date.now()/30_000) > enrolledStep && Date.now() >= nativeWindowEnds, 35_000);
    const next = code(); assert.equal((await one.call("/api/auth/two-factor/verify-totp", { code: next })).status, 200, "A fresh TOTP step must authenticate.");
    const two = cookieJar(); await two.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password: humanPassword });
    assert.equal((await two.call("/api/auth/two-factor/verify-totp", { code: next })).status, 401, "Independent-challenge replay must be rejected.");
    const freshWindow = Date.now() + 61_000; await wait(() => Date.now() >= freshWindow, 65_000);
    const invalid = cookieJar(); await invalid.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password: humanPassword });
    const accepted = new Set([-1,0,1].map(code)); let wrong = 0; while (accepted.has(String(wrong).padStart(6,"0"))) wrong++;
    const charged = () => observe(db => db.prepare("SELECT coalesce(sum(charged),0) n FROM authentication_factor_budgets WHERE scope='totp' AND epoch=?").get(Math.floor(Date.now()/60_000)).n);
    const before = charged(); assert.equal((await invalid.call("/api/auth/two-factor/verify-totp", { code: String(wrong).padStart(6,"0") })).status, 401, "A fresh-window invalid guess must fail authentication.");
    assert.equal(charged(), before+1);
    for (let i=0;i<5;i++) assert([401,429].includes((await invalid.call("/api/auth/two-factor/verify-totp", { code: String(wrong).padStart(6,"0") })).status));
    assert.equal((await invalid.call("/api/auth/two-factor/verify-totp", { code: code() })).status, 429);
    await stop();
  });
  /**
   * D3-1d factor choice with the real provider, by the local operator under the controller lock (the controller is
   * stopped, better-auth selected). The human holds the TOTP factor the step above enrolled. A recovery that names
   * `factors: "preserve"` changes the password only: the new password still meets the TOTP challenge. A recovery with
   * `factors: "reset"` deletes the TOTP and passkey rows and clears the two-factor flag in the same change: the new
   * password signs in with no challenge. Each is audited with the operator as author (local_lock) and the receipt's
   * revision; the reset adds factors_reset under the same revision. No role changes. Two sign-ins per controller run.
   */
  await step("account-recover-factors-preserved-then-reset", async () => {
    const roles = roleState(), lock = { actor: OPERATOR, method: "local_lock" }, args = ["account", "recover", humanId, "--input-stdin"];
    const signIn = secret => cookieJar().call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password: secret });
    const subject = activeSubject(humanId); assert.equal(typeof subject, "string", "The human has an active provider mapping.");
    assert.deepEqual(factorRows(subject), { totp: 1, passkeys: 0, enabled: 1 }, "The human holds the TOTP factor enrolled above.");
    const preservedPassword = fixturePassword(), resetPassword = fixturePassword();
    const beforePreserve = providerAudit(humanId);
    const kept = providerReceipt(await json(currentCli, args, {}, { newPassword: preservedPassword, factors: "preserve" }), humanId, "offline recover, factors preserved");
    assert.deepEqual(factorRows(subject), { totp: 1, passkeys: 0, enabled: 1 }, "Preserving keeps every factor.");
    assert.deepEqual(providerAuditSince(humanId, beforePreserve), recoveredRows(lock, kept.revision), "The preserving recovery changed the password only.");
    await start();
    try {
      assert.equal((await signIn(humanPassword)).status, 401, "The replaced password no longer signs in.");
      assert.equal((await signIn(preservedPassword)).body.outcome, "challenge", "The new password still meets the kept TOTP challenge.");
    } finally { await stop(); }
    humanPassword = preservedPassword;
    const beforeReset = providerAudit(humanId);
    const cleared = providerReceipt(await json(currentCli, args, {}, { newPassword: resetPassword, factors: "reset" }), humanId, "offline recover, factors reset");
    assert.notEqual(cleared.revision, kept.revision, "Each change has its own revision.");
    assert.deepEqual(factorRows(subject), { totp: 0, passkeys: 0, enabled: 0 }, "The reset removed every factor.");
    assert.deepEqual(providerAuditSince(humanId, beforeReset), recoveredRows(lock, cleared.revision, true), "The password and the factors are audited under one revision.");
    await start();
    try {
      assert.equal((await signIn(preservedPassword)).status, 401, "The replaced password no longer signs in.");
      const login = await signIn(resetPassword);
      assert.equal(login.status, 200); assert.equal(login.body.authenticated, true, "With no factor left, the new password signs in without a challenge.");
    } finally { await stop(); }
    humanPassword = resetPassword;
    assert.deepEqual(roleState(), roles, "A recovery grants or revokes no role.");
    await assertNoProviderSecretLeak("factor preserve and reset");
    providerEvidence.factors = { by: "operator/local_lock", before: { totp: 1, passkeys: 0 }, preserve: { factorsKept: true, newPasswordMeets: "challenge", audit: ["password_recovered"] },
      reset: { factorsLeft: 0, twoFactorEnabled: false, newPasswordSignsIn: "without challenge", audit: ["factors_reset", "password_recovered"], oneRevision: true },
      oldPasswordsRefused: 2, roles: "unchanged" };
  });
  const retained = await preparedRecoveryAcceptance({ agentToken: currentAgentCredential.token });
  await shutdownBeforeCompletionAcceptance();
  await step("raw-database-rollback-fence-and-protected-recovery", async () => {
    const backup = join(root, "rollback.sqlite3"); const db = new native.Database(join(data, "state.sqlite3"), { readonly: true }); try { await db.backup(backup); } finally { db.close(); }
    // S2: both S1-3 threads (the control and the committed uncertain write) with their history, as the operator wrote them.
    const titles = [retained.controlTitle, retained.body.title];
    const operatorThreads = () => observe(db => ({
      threads: db.prepare("SELECT * FROM knowledge_threads WHERE title IN (?, ?) ORDER BY id").all(...titles),
      history: db.prepare("SELECT h.* FROM knowledge_history h JOIN knowledge_threads t ON h.record_kind='thread' AND h.record_id=t.id WHERE t.title IN (?, ?) ORDER BY h.id").all(...titles) }));
    const original = operatorThreads();
    assert.equal(original.threads.length, 2); assert.equal(original.history.length, 2);
    for (const thread of original.threads) assert.equal(thread.created_by, OPERATOR);
    for (const entry of original.history) assert.deepEqual([entry.operation, entry.principal_id, entry.authentication_method], ["created", OPERATOR, "local_socket"]);
    // D3-1d: an operator recovery after the copy, which the rollback loses with everything else after it.
    const recoverArgs = ["account", "recover", humanId, "--input-stdin"], lock = { actor: OPERATOR, method: "local_lock" };
    const rolledBack = providerReceipt(await json(currentCli, recoverArgs, {}, { newPassword: replacement }), humanId, "recovery after the copy");
    assert(providerAudit(humanId).some(row => row.revision === rolledBack.revision), "The recovery after the copy is audited.");
    await cp(backup, join(data, "state.sqlite3")); await rm(join(data, "state.sqlite3-wal"), { force: true }); await rm(join(data, "state.sqlite3-shm"), { force: true });
    // S1-4: the restored image still holds both completed keys of the S1-3 flow; the explicit quarantine invalidates them.
    const surviving = () => [retained.controlKey, retained.key].map(key => idempotencyRecords(key).map(({ state, retained: kept }) => ({ state, retained: kept })));
    assert.deepEqual(surviving(), [[{ state: "completed", retained: 1 }], [{ state: "completed", retained: 1 }]], "The restored image holds both completed keys.");
    assert.deepEqual(operatorThreads(), original, "The restored image holds both operator threads and their history.");
    assert(!providerAudit(humanId).some(row => row.revision === rolledBack.revision), "The restored image lost the later recovery.");
    await fenceRefusal(currentCli, ["auth", "status"], "security_fence_recovery_required");
    // D3-1d: the fenced image refuses an operator recovery before any effect, as every ordinary command.
    const fenced = await sourceFiles();
    await fenceRefusal(currentCli, recoverArgs, "security_fence_recovery_required", {}, { newPassword: replacement });
    assert.deepEqual(await sourceFiles(), fenced, "The fenced recovery left the database, WAL, witness and plan as they were.");
    const inspected = await json(currentCli, ["auth", "fence", "inspect"]);
    await json(currentCli, ["auth", "fence", "resume", "--expect", inspected.preflight, "--mode", "better-auth"]);
    assert.deepEqual(surviving(), [[{ state: "unknown", retained: 0 }], [{ state: "unknown", retained: 0 }]], "The quarantine turned every surviving completed key into unknown without its result.");
    assert.equal(observe(db => db.prepare("SELECT count(*) n FROM operation_idempotency WHERE state<>'unknown' OR result_json IS NOT NULL").get().n), 0,
      "No record keeps a replayable result after the quarantine.");
    // The resumed database needs the upgrade again before any credential recovery.
    assert.deepEqual(await refusal(currentCli, ["auth", "status"]), UPGRADE_REQUIRED);
    // D3-1d: while the upgrade is pending, an operator recovery is refused before any effect.
    const pending = await sourceFiles();
    assert.deepEqual(await refusal(currentCli, recoverArgs, {}, { newPassword: replacement }), UPGRADE_REQUIRED, "No recovery while the upgrade is pending.");
    assert.deepEqual(await sourceFiles(), pending, "The refused recovery left the database, WAL, witness and plan as they were.");
    // The quarantine cleared every parent; the operator accepts the same links again (link rows are never changed).
    const upgrade = await json(currentCli, ["upgrade", "inspect", ...await decisionsArgs()]); assert.equal(upgrade.state, "upgrade_needed"); assert.equal(upgrade.marker, "pending");
    if (repositories.upgradeLinks) assertLinkedReview(upgrade);
    // S2: the quarantine keeps the reserved author and its history; the repeated upgrade finds it present.
    assertOperatorReview("rollback quarantine", upgrade, "present");
    // D3-1a: the quarantine deleted every account grant; the owner conversion is already recorded (or the installation
    // never had an owner), so neither the authority domain nor the account domain derives an admin again.
    assert.deepEqual(upgrade.review.authority.admin, { decision: "none", reason: "no_owner" });
    // D3-1b: from schema 58 the operator grants admin (admin-role grant), so the review no longer says that nothing can.
    assert(!JSON.stringify(upgrade).includes("No operation of this release grants admin"), "The upgrade review no longer says that no operation grants admin.");
    assertAccountReview("rollback quarantine", upgrade, fresh
      ? { conversion: "fresh", owners: [], admin: { decision: "none", reason: "no_owner" } }
      : { conversion: "recorded", owners: [{ id: humanId, status: "active" }], admin: { decision: "none", reason: "already_converted" } });
    await json(currentCli, ["upgrade", "apply", "--expect", upgrade.planHash, "--backup-dir", maintenanceBackups]);
    if (repositories.upgradeLinks) assertLinkedParents();
    assertReservedOperator("rollback quarantine and upgrade");
    assert.deepEqual(operatorThreads(), original, "The quarantine and the upgrade keep both operator threads and their history unchanged.");
    observe(db => {
      assert.equal(db.prepare("SELECT count(*) n FROM principal_credentials WHERE status='active'").get().n, 0);
      for (const table of ["knowledge_project_grants", "runtime_delegations", "runtime_human_memberships"]) assert.equal(db.prepare(`SELECT count(*) n FROM ${table} WHERE revoked_at IS NULL`).get().n, 0);
    });
    // D3-1d: the protected recovery of the quarantined human is the operator's account.recover under the lock.
    const quarantinedAudit = providerAudit(humanId);
    const restored = providerReceipt(await json(currentCli, recoverArgs, {}, { newPassword: replacement }), humanId, "recovery after the quarantine and the upgrade");
    assert.notEqual(restored.revision, rolledBack.revision, "The recovery after the quarantine is a new change.");
    assert.deepEqual(providerAuditSince(humanId, quarantinedAudit), recoveredRows(lock, restored.revision), "One recovery, by the operator under the lock.");
    await start(); const recovered = cookieJar();
    // The quarantine cleared every password: neither the first nor the last one before it signs in.
    assert.equal((await recovered.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password })).status, 401);
    assert.equal((await recovered.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password: humanPassword })).status, 401);
    humanPassword = replacement;
    providerEvidence.quarantine = { lostByRollback: "the recovery after the copy (its audit row is gone from the restored image)",
      fenced: "security_fence_recovery_required, nothing written", upgradePending: "upgrade_required, nothing written",
      after: { by: "operator/local_lock (account recover)", receipt: ["accountId", "revision"], audit: "authentication.provider.password_recovered" },
      earlierPasswordsRefused: 2, newPasswordSignsIn: true };
    const login = await recovered.call("/api/auth/sign-in/email", { email: HUMAN_EMAIL, password: replacement }); assert.equal(login.status, 200);
    assert.equal((await recovered.call("/api/auth/get-session")).body.principal.id, humanId);
    // The recovered human holds no role: project.list releases nothing, and the removed client route is no other way in.
    assert.deepEqual(await recovered.call("/api/operations/project.list", {}), { status: 200, body: { items: [], nextCursor: null } });
    await retiredClientRoutes("api-cookie/better-auth/after-quarantine-recovery", "better-auth", "provider_session", cookieRouteCall(recovered));
    // The repeated upgrade grants no admin: the recovered human holds no role, and its account requests are denied.
    assert.equal(observe(db => db.prepare("SELECT count(*) n FROM account_grants").get().n), 0, "No account grant after the quarantine and the repeated upgrade.");
    assert.deepEqual(await recovered.call("/api/operations/account.list", {}), { status: 403, body: operationRefusal("permission_denied", "forbidden", 403, "none") });
    // The recovered session no longer reads the repositories' projects: the admin it held before the rollback is not re-derived.
    // In both lanes now (D3-3b): the fresh lane's registrations were attached to their projects before the quarantine.
    await repositoryReads("api-cookie/better-auth/no-role-after-rollback-recovery", (operation, input) => recovered.call(`/api/operations/${operation}`, input), false);
    for (const agent of new Set([oldAgentCredential, currentAgentCredential])) await knowledgeRouteRetired(agent.token, knowledge.id);
    // The same operator, key and input after the quarantine: outcome unknown, never the pre-recovery result and never a second run.
    const [threadId] = retained.threads(retained.body.title);
    const afterQuarantine = await socketOperation("knowledge.create_thread", retained.body, { "Idempotency-Key": retained.key });
    assert.deepEqual(afterQuarantine, { status: 409, body: { error: { category: "outcome_unknown", status: 409, reason: "previous_attempt_outcome_unknown", retry: "inspect_first", effect: "unknown" } } },
      "A surviving key answers outcome_unknown after the explicit recovery.");
    assert.deepEqual(retained.threads(retained.body.title), [threadId], "No second thread after the quarantine.");
    assert.deepEqual(operatorThreads(), original, "The unknown outcome reattributes nothing and adds no history.");
    /**
     * D3-1b, admin re-provisioning after the quarantine: it deleted every role (the admin and every project role) and
     * moved each set's revision, and the repeated upgrade re-derived none. The recovered human cannot restore itself; the
     * local operator grants admin again at the revision account.get releases, and the human's session regains it.
     */
    assert.deepEqual(accountGrantRows(roleFixture.agent.id), [], "No project role survives the quarantine.");
    assert.deepEqual(roleState().grants, [], "No role of any kind survives the quarantine.");
    const zero = (await json(currentCli, ["account", "get", humanId])).account;
    assert.deepEqual(zero.roles, NO_ROLES);
    assert.match(zero.adminRevision, REVISION_HEX, "The quarantine's deletion gave the admin set a new revision: it never reads 0 again.");
    assert.deepEqual(await recovered.call("/api/operations/admin_role.grant", { accountId: humanId, expectedRevision: zero.adminRevision }),
      { status: 403, body: permissionDenied("admin_role.grant") }, "The recovered human cannot grant itself admin.");
    const reprovisionKey = "installed-admin-reprovisioning", reprovisionArgs = ["admin-role", "grant", humanId, "--expected-revision", zero.adminRevision, "--idempotency-key", reprovisionKey];
    const reprovisioned = await json(currentCli, reprovisionArgs);
    assert.match(reprovisioned.revision, REVISION_HEX); assert.deepEqual(reprovisioned, roleChange(null, humanId, "admin", true, true, reprovisioned.revision));
    assert.deepEqual(await json(currentCli, reprovisionArgs), reprovisioned, "The connected CLI replays the re-provisioning.");
    assert.deepEqual(roleAudit(humanId).at(-1), roleEvent("admin_role.granted", { actor: OPERATOR, method: "local_socket" }, "human", "admin"));
    const readmitted = await recovered.call("/api/operations/account.list", {});
    assert.equal(readmitted.status, 200, "The re-provisioned admin manages accounts again."); assertAccountList("api-cookie/better-auth re-provisioned admin", readmitted.body);
    roleEvidence.reprovisioned = { quarantine: "every account grant deleted, revisions moved", upgrade: "derives no admin (already_converted or fresh)", selfGrant: "permission_denied",
      by: "operator/local_socket at account.get's adminRevision", replayed: true, sessionRegains: "account.list 200" };
    await stop();
    fenceRecovery.quarantine = { path: "restored earlier image, auth fence resume, upgrade inspect, upgrade apply", survivingKeys: 2, before: "completed",
      afterResume: "unknown without result", replayableRecords: 0, retry: afterQuarantine.body.error, threads: 1,
      operatorPrincipal: "present", operatorThreadsAndHistory: { threads: 2, createdEntries: 2, author: OPERATOR, method: "local_socket", unchanged: true } };
    assert.deepEqual(observe(db => db.prepare("SELECT id,kind,status FROM remote_principals WHERE kind='owner'").all()), [], "No principal keeps the retired owner kind.");
    assert.deepEqual(observe(db => db.prepare("SELECT id,kind,status FROM remote_principals WHERE id=?").get(humanId)), { ...before.principal, kind: "human" });
    assert.deepEqual(ownerContinuity().record.map(record => ({ origin: record.origin, owners: record.owners })), [{ origin: fresh ? "fresh" : "upgrade", owners: fresh ? 0 : 1 }],
      "The quarantine and the repeated upgrade keep the one owner-continuity record.");
    assert.equal(observe(db => db.prepare("SELECT title FROM knowledge_tasks WHERE id=?").get(task.value.id).title), "Old history");
  });
  if (oldBackup) {
    const restoreAndResume = async label => {
      await step(`${label}-public-backup-restore-requires-resume`, async () => {
        assert.equal((await command(currentCli, ["backup", "restore", oldBackup, "--confirm", "replace-entire-installation"])).code, 0, "The candidate must restore the public 0.1.1 application backup.");
        await fenceRefusal(currentCli, ["auth", "status"], "security_fence_recovery_required");
        const preflight = await json(currentCli, ["auth", "fence", "inspect"]);
        assert.equal(preflight.schemaVersion, PUBLIC_BASELINE.schema);
        assert.equal(preflight.code, "security_fence_recovery_required"); assert.equal(preflight.establishmentAllowed, false);
        // Refused because the restore is fenced, not for a missing argument: --backup-dir is given, and no copy is taken.
        const refused = join(root, `${label}-refused-establishment`);
        const establish = await command(currentCli, ["auth", "fence", "establish", "--expect", preflight.preflight, "--backup-dir", refused]);
        assert.equal(establish.code, 1); assert.equal(JSON.parse(establish.stderr.trim().split("\n").at(-1)).code, "security_fence_recovery_required");
        assert.deepEqual(await readdir(refused).catch(error => { if (error.code === "ENOENT") return []; throw error; }), []);
        const unchanged = await json(currentCli, ["auth", "fence", "inspect"]); assert.equal(unchanged.preflight, preflight.preflight);
        const resumed = await json(currentCli, ["auth", "fence", "resume", "--expect", unchanged.preflight, "--mode", "token"]);
        assert.equal(resumed.nextStep, "upgrade inspect");
        // After a restore: resume, inspect and apply, then credentials.
        assert.deepEqual(await refusal(currentCli, ["auth", "status"]), UPGRADE_REQUIRED);
        // The 0.1.1 backup holds both registrations and their current links; the operator accepts the links again.
        const upgrade = await json(currentCli, ["upgrade", "inspect", ...await decisionsArgs()]); assert.equal(upgrade.state, "upgrade_needed"); assert.equal(upgrade.marker, "pending");
        assert.equal(upgrade.schemaVersion, CURRENT_SCHEMA); assertLinkedReview(upgrade);
        // S2: the restored 0.1.1 data has no reserved author; the resume does not create it, the upgrade act does.
        assert.deepEqual(reservedRows(), [], "The resume of restored 0.1.1 data does not create the reserved author.");
        assertOperatorReview(`${label} restore`, upgrade, "create");
        assertAccountReview(`${label} restore`, upgrade, { conversion: "convert", owners: [{ id: humanId, status: "active" }], admin: { decision: "grant", accountId: humanId } });
        const applied = await json(currentCli, ["upgrade", "apply", "--expect", upgrade.planHash, "--backup-dir", join(root, `${label}-maintenance-backups`)]);
        assert.equal(applied.state, "current"); assert.deepEqual(marker(), { state: "complete", plan_hash: upgrade.planHash });
        assertLinkedParents();
        assertReservedOperator(`${label} restore, resume and upgrade`);
        assert.deepEqual(ownerContinuity(), { record: [{ origin: "upgrade", owners: 1, identity: 1, plan_hash: upgrade.planHash }],
          members: [{ principal_id: humanId, source_status: "active" }] }, "The restore's upgrade records its own conversion.");
      });
      await step(`${label}-restored-data-preserved-and-authority-quarantined`, async () => {
        // D3-1a: the restored owner is converted again, in place, by the upgrade that follows the restore.
        const after = continuity(); assert.equal(after.schema, CURRENT_SCHEMA); assert.deepEqual(after.principal, { ...before.principal, kind: "human" });
        assert.deepEqual(accountRows().filter(row => row.kind === "owner"), []);
        assert.deepEqual(accountGrantRows(humanId), [{ role: "admin", scope_kind: "installation", project_id: null }], "The restored owner's conversion grants it the installation admin.");
        // S2: the restored history keeps its released author labels through the resume and the upgrade.
        const columns = Object.keys(before.history[0]);
        assert.deepEqual(after.history.slice(0, before.history.length).map(row => Object.fromEntries(columns.map(name => [name, row[name]]))), before.history);
        assert(after.historySequence >= before.historySequence);
        assert(after.credentials.every(value => value.status === "revoked"));
        assert(after.grants.every(value => value.revoked_at !== null));
        observe(db => {
          assert.equal(db.prepare("SELECT title FROM knowledge_tasks WHERE id=?").get(task.value.id).title, "Old history");
          assert.equal(db.prepare("SELECT id FROM knowledge_tasks WHERE id=?").get(postUpgradeTask.value.id), undefined, "Snapshot restore loses later writes, as documented.");
        });
        const freshToken = await json(currentCli, ["auth", "token", "generate"]);
        /**
         * D3-1c removed the token-mode agent issuer (rows 11.8 and 11.10): in token mode no agent token is issued
         * (account.token_issue is better-auth only, and identity issue-agent-token is gone). The restore's grant and
         * credential reset is first shown on the rows: the old agent holds no active credential, no live legacy grant and
         * no account grant, and every earlier token is refused below. The renewed agent comes after, the supported way.
         */
        assert.deepEqual(await refusal(currentCli, ["account", "token-issue", oldAgent.id]), accountsNotEnabled("account.token_issue"), "No agent token is issued in token mode.");
        await identityRemoved(currentCli, ["identity", "issue-agent-token", "--principal-id", oldAgent.id, "--label", "after protected restore"], { WORKTREE_CONTROL_TOKEN: freshToken.token });
        observe(db => {
          assert.equal(db.prepare("SELECT count(*) n FROM principal_credentials WHERE principal_id=? AND status='active'").get(oldAgent.id).n, 0, "The restored agent holds no active credential.");
          assert.equal(db.prepare("SELECT count(*) n FROM knowledge_project_grants WHERE principal_id=? AND revoked_at IS NULL").get(oldAgent.id).n, 0, "The restored agent holds no live legacy grant.");
          assert.equal(db.prepare("SELECT count(*) n FROM account_grants WHERE account_id=?").get(oldAgent.id).n, 0, "The restored agent holds no role.");
        });
        await start();
        for (const token of new Set([installation.token, oldOwner.token, oldAgentCredential.token, revokedBefore.token, revokedAfter.token, disposable.token.token,
          currentAgentCredential.token, roleFixture.agent.token, ...issuedTokens.map(issued => issued.token)])) {
          for (const url of [sessionURL(), mcpURL]) {
            await credentialRejected(url, token, tokenModeRefusal(token), "Restoring old data must never revive any prior authority");
          }
        }
        const authorized = await bearerProbe(sessionURL(), freshToken.token);
        await authorized.arrayBuffer(); assert.equal(authorized.status, 200);
        // The new installation token reads the restored task on the operations API and /mcp/operations (D3-2b); the
        // retired route and the removed MCP address answer all 37 legacy Knowledge operations terminally (D3-3b).
        await knowledgeChecks.taskRead(`${label}-restore installation`, freshToken.token, { projectId: knowledge.id, taskId: task.value.id, title: "Old history", visible: true });
        await knowledgeChecks.legacySurface(`${label}-restore installation`, { secret: freshToken.token, call: legacyKnowledgeCall(freshToken.token),
          authority: "installation", projectId: knowledge.id });
        // The restored registrations read their real worktrees under the new installation token, over HTTP and MCP.
        await repositoryReads(`${label}-restore/api-bearer/token`, bearerRead(freshToken.token), true);
        const operations = new operationsSdk.Client({ name: "restored-operations", version: "1" }); clients.push(operations);
        await operations.connect(new operationsSdk.StreamableHTTPClientTransport(new URL(mcpURL), { requestInit: { headers: { Authorization: `Bearer ${freshToken.token}` } } }));
        await repositoryReads(`${label}-restore/mcp/token`, toolRead(operations), true);
        await stop();
        /**
         * D3-1c, the renewed agent on the restored data, with the controller stopped. The operator makes the real
         * provider ready on these directories: the existing installation keeps its protected authentication-provider.json
         * (a database restore neither brings nor removes it), the empty installation has none and is configured with a
         * generated signing secret. The operator selects better-auth and issues the restored agent one token with
         * account.token_issue under the controller lock. The restored data holds no enrolled human, which D3-1a allows:
         * the controller still starts on loopback in better-auth, where the token authenticates and confers nothing on the
         * restored task (the check of account-tokens-refused-in-token-mode-and-agent-denied-without-grant-in-better-auth).
         * In token mode the same active token is then refused on every path with no credential use recorded, while the
         * new installation token keeps its access. The operator revokes it offline in better-auth with
         * account.token_revoke and selects token mode again, so no live token remains. No grant, role, principal or
         * earlier credential changes, every earlier token stays refused, the new installation token keeps its access, and
         * no delivered token leaks.
         */
        const lock = { actor: OPERATOR, method: "local_lock" };
        const providerConfiguration = (await json(currentCli, ["auth", "provider", "status"])).configuration;
        assert.equal(providerConfiguration, label === "existing-installation" ? "valid" : "missing", "A database restore neither brings nor removes the provider configuration.");
        if (providerConfiguration === "missing") {
          await json(currentCli, ["auth", "provider", "configure", "--input-stdin"], {}, { module: entry, origin, signingSecret: { kind: "generate" } });
          assert.equal((await json(currentCli, ["auth", "provider", "status"])).configuration, "valid", "The generated configuration is valid.");
        }
        const authorityBefore = authorityState();
        await json(currentCli, ["auth", "mode", "set", "better-auth"]);
        const restoredToken = delivered(await json(currentCli, ["account", "token-issue", oldAgent.id, "--label", "after protected restore"]), oldAgent.id);
        assert.deepEqual(activeCredentials(oldAgent.id), [restoredToken.id], "The restored agent holds exactly its new token.");
        assert.deepEqual((await tokenSummaries(oldAgent.id)).find(entry => entry.tokenId === restoredToken.id), tokenSummary(restoredToken.id, "after protected restore", "active"));
        assert.deepEqual(tokenAudit(oldAgent.id), [tokenIssued(lock, restoredToken.id, 0)], "The restore's upgrade had revoked every earlier token: the issue replaced none.");
        // D3-1a: no human of the restored data is enrolled with the provider (the restore brought no provider subject),
        // and better-auth still starts on loopback with the configured provider.
        assert.equal((await json(currentCli, ["account", "get", humanId])).account.enrollment, "absent", "The restored human is not enrolled.");
        assert.equal(observe(db => db.prepare("SELECT count(*) n FROM authentication_provider_subjects").get().n), 0, "The restored data holds no provider subject.");
        const restored = { id: restoredToken.id, token: restoredToken.token, accountId: oldAgent.id };
        let betterAuth, tokenMode;
        await start();
        try { betterAuth = await betterAuthAgentWithoutGrant(restored, `${label} restored agent`); } finally { await stop(); }
        await json(currentCli, ["auth", "mode", "set", "token"]);
        await start();
        try { tokenMode = await tokenModeRefusesAccountTokens([restored], freshToken.token, `${label} restored agent`); } finally { await stop(); }
        await json(currentCli, ["auth", "mode", "set", "better-auth"]);
        assert.deepEqual(await json(currentCli, ["account", "token-revoke", oldAgent.id, restoredToken.id]), { accountId: oldAgent.id, tokenId: restoredToken.id, changed: true });
        assert.deepEqual((await tokenSummaries(oldAgent.id)).find(entry => entry.tokenId === restoredToken.id), tokenSummary(restoredToken.id, "after protected restore", "revoked"));
        assert.deepEqual(tokenAudit(oldAgent.id), [tokenIssued(lock, restoredToken.id, 0), tokenRevoked(lock, restoredToken.id)], "One audit row per change.");
        await json(currentCli, ["auth", "mode", "set", "token"]);
        assert.equal((await json(currentCli, ["auth", "status"])).configuredMode, "token", "The restored installation is back in token mode.");
        assert.deepEqual(activeCredentials(oldAgent.id), [], "No live token remains.");
        // The authentication settings row changes with the two mode selections; everything else is compared.
        const withoutSettings = value => { const copy = { ...value }; delete copy.settings; return copy; };
        const authorityKept = withoutSettings(authorityBefore), authorityNow = withoutSettings(authorityState());
        assert.deepEqual(authorityNow.credentials.filter(row => row.id === restoredToken.id).map(row => row.status), ["revoked"]);
        assert.deepEqual({ ...authorityNow, credentials: authorityNow.credentials.filter(row => row.id !== restoredToken.id) }, authorityKept,
          "No principal, grant, role or earlier credential changed: only the new token was added, and it is revoked.");
        await start();
        try {
          for (const url of [sessionURL(), mcpURL]) await credentialRejected(url, restoredToken.token, "credential_not_accepted_here");
          await knowledgeRouteRetired(restoredToken.token, knowledge.id);
          for (const token of new Set([installation.token, oldOwner.token, oldAgentCredential.token, revokedBefore.token, revokedAfter.token, disposable.token.token,
            currentAgentCredential.token, roleFixture.agent.token, ...issuedTokens.map(issued => issued.token)])) {
            for (const url of [sessionURL(), mcpURL]) {
              await credentialRejected(url, token, tokenModeRefusal(token), "No earlier token comes back after the renewal and its revoke");
            }
          }
          const kept = await bearerProbe(sessionURL(), freshToken.token);
          await kept.arrayBuffer(); assert.equal(kept.status, 200, "The new installation token keeps its access.");
          await knowledgeChecks.taskRead(`${label}-restore installation kept`, freshToken.token, { projectId: knowledge.id, taskId: task.value.id, title: "Old history", visible: true });
        } finally { await stop(); }
        await assertNoTokenLeak(`${label} restore`);
        tokenEvidence.restored ??= [];
        tokenEvidence.restored.push({ label, tokenModeIssue: "accounts_not_enabled", legacyIssuer: "unknown identity command", activeCredentials: 0, liveLegacyGrants: 0, roles: 0,
          earlierTokensRefused: true,
          provider: providerConfiguration === "missing" ? "configured offline with a generated signing secret" : "kept: the restore left authentication-provider.json as it was",
          renewed: { accountId: oldAgent.id, tokenId: restoredToken.id, issuedBy: "operator/local_lock (account.token_issue in better-auth)",
            authenticated: "operations API and /mcp/operations in better-auth, on restored data with no enrolled human", betterAuth, tokenMode,
            revokedBy: "operator/local_lock (account.token_revoke in better-auth, then token mode again)", liveTokensAfterRevoke: 0, refusedAfterRevoke: true },
          enrolledHumans: 0, renewedAgentKnowledgeRead: betterAuth.operationsKnowledgeTask, authorityUnchanged: true, installationTokenKept: true });
        knowledgeChecks.evidence.restored.push({ label, installationTaskRead: ["api", "mcp"], installationAttachmentPolicy: tokenMode.installation.operationsAttachmentPolicy,
          legacy: `${RETIRED_LEGACY_KNOWLEDGE.length} legacy Knowledge operations refused on the retired route and the removed MCP address; nothing archived`,
          renewedAgentTaskRead: betterAuth.operationsKnowledgeTask, renewedAgentAttachmentPolicy: betterAuth.operationsAttachmentPolicy, renewedAgentLegacy: betterAuth.legacyKnowledge });
      });
    };
    await restoreAndResume("existing-installation");
    const originalArgs = directoryArgs;
    directoryArgs = ["--data-dir", join(root, "empty-data"), "--state-dir", join(root, "empty-state")];
    await mkdir(directoryArgs[1], { mode: 0o700 }); await mkdir(directoryArgs[3], { mode: 0o700 });
    try { await restoreAndResume("empty-installation"); } finally { directoryArgs = originalArgs; }
  }
  await interruptedWriteAcceptance({ maintenanceBackups });
  // Reset evidence replaces the former "grants preserved" claim: an upgrade revokes every old grant and credential.
  const authority = fresh ? { upgrade: `none: fresh installation at schema ${CURRENT_SCHEMA} with a complete marker`,
      seededAccountToken: "refused in token mode, authenticates in better-auth (evidence.tokens.modeBoundary)",
      legacyKnowledgeGrants: "none: the candidate has no legacy grant writer (D3-1b); Knowledge content is seeded by the operator through the private socket (D3-2b)" }
    : { upgrade: { planHash, ...resetEvidence }, preUpgradeCredentialsRejected: true, newCredentialDeniedWithoutGrant: true, installationTokenKept: true,
      legacyRegrant: "removed (D3-1b): identity grant-knowledge is refused; access returns only through role.grant (evidence.roles.agent)",
      ownerConvertedToHumanAdmin: humanId, ownerRecovery: "retired: the operator issues the new agent credential with account.token_issue in better-auth; it grants nothing and is refused in token mode" };
  // D3-1a: every surface in every mode answered the account operations as the contract requires.
  assert.deepEqual(accountEvidence.catalogues, {
    open: { caller: "installation", tools: FULL_TOOLS.length, accountTools: true },
    token: { caller: "installation", tools: FULL_TOOLS.length, accountTools: true },
    "better-auth": { caller: "agent", tools: OPERATION_TOOLS.length, accountTools: false },
  });
  for (const mode of ["open", "token"]) for (const surface of ["unix", "cli-offline", "worker-tls", "mcp", "api-bearer"]) {
    assert(accountEvidence.refusals.some(entry => entry.mode === mode && entry.surfaces.includes(surface)), `${surface}/${mode} account refusals`);
  }
  for (const surface of ["worker-tls", "api-bearer"]) assert(accountEvidence.refusals.some(entry => entry.mode === "better-auth" && entry.surfaces.includes(surface)), `${surface}/better-auth account refusals`);
  assert.deepEqual(accountEvidence.operator.map(entry => entry.surfaces.join("+")).sort(), ["cli-offline", "unix+cli-socket"]);
  assert.deepEqual(accountEvidence.human.map(entry => entry.role), [fresh ? "none" : "admin"]);
  assert(accountEvidence.invalidation && accountEvidence.runtimeDiagnostics);
  if (fresh) assert(accountEvidence.fresh); else assert(accountEvidence.retired);
  // S2: every local path in every supported mode, and the network installation in token and open mode, had its provenance checked.
  const checkedSurfaces = new Set(operatorProvenance.writes.map(write => write.surface));
  for (const mode of ["open", "token", "better-auth"]) for (const surface of ["unix", "cli-socket", "cli-offline"]) assert(checkedSurfaces.has(`${surface}/${mode}`), `${surface}/${mode} provenance`);
  for (const mode of ["open", "token"]) for (const surface of ["api-bearer", "mcp"]) assert(checkedSurfaces.has(`${surface}/${mode}`), `${surface}/${mode} provenance`);
  assert.deepEqual(operatorProvenance.offlineKeyedRefusals.map(entry => entry.mode).sort(), ["better-auth", "open", "token"]);
  // D3-1b: every surface in every mode answered the role operations as the contract requires, and the real role flows ran.
  for (const mode of ["open", "token"]) for (const surface of ["unix", "cli-socket", "cli-offline", "mcp", "api-bearer", "worker-tls"]) {
    assert(roleEvidence.refusals.some(entry => entry.mode === mode && entry.surfaces.includes(surface)), `${surface}/${mode} role refusals`);
  }
  for (const surface of ["unix", "cli-socket", "mcp", "api-bearer", "worker-tls"]) {
    assert(roleEvidence.refusals.some(entry => entry.mode === "better-auth" && entry.surfaces.includes(surface)), `${surface}/better-auth role refusals`);
  }
  for (const key of ["offline", "firstAdmin", "lastAdmin", "agent", "concurrent", "removed", "reprovisioned"]) assert(roleEvidence[key], `role evidence: ${key}`);
  assert.equal(roleEvidence.firstAdmin.lane, fresh ? "fresh" : "upgraded");
  assert(roleEvidence.scopedReads.length >= 2, "The scoped reader read the real repositories over HTTP and MCP.");
  assert(roleEvidence.scopedReads.every(entry => entry.lane !== "no registration"), "In both lanes the scoped reader's project holds the linked registration and its worktrees.");
  assert(fenceRecovery.shutdownBeforeCompletion, "D2b-2: the orderly shutdown between the content transaction and completion ran.");
  // D3-1c: the token operations ran for real in this lane, every removed issuer was refused, and nothing leaked.
  for (const key of ["seeding", "issuedOffline", "lifecycle", "removed"]) assert(tokenEvidence[key], `token evidence: ${key}`);
  assert.equal(tokenEvidence.seeding.lane, fresh ? "fresh" : "upgraded");
  assert.deepEqual(tokenEvidence.offline.map(entry => entry.mode), ["better-auth"], "The offline token refusals ran under the lock in better-auth mode.");
  assert(tokenEvidence.leaks.length >= 1 && tokenEvidence.leaks.every(entry => entry.found === 0));
  if (oldBackup) {
    assert.deepEqual(tokenEvidence.restored?.map(entry => entry.label), ["existing-installation", "empty-installation"]);
    assert.deepEqual(tokenEvidence.restored.map(entry => [entry.renewedAgentKnowledgeRead, entry.renewed.liveTokensAfterRevoke]), [["resource_not_found", 0], ["resource_not_found", 0]]);
    assert.equal(new Set(tokenEvidence.restored.map(entry => entry.renewed.tokenId)).size, 2, "Each restore lane issued its own token.");
    assert.deepEqual(tokenEvidence.restored.map(entry => [entry.enrolledHumans, entry.renewed.betterAuth.operationsActor, entry.renewed.tokenMode.operationsApi,
      entry.renewed.tokenMode.credentialUseRecorded, entry.renewed.tokenMode.tokens]), tokenEvidence.restored.map(entry => [0, "agent", "credential_not_accepted_here", false, [entry.renewed.tokenId]]),
    "Each restore lane proved its renewed token in better-auth and refused it in token mode.");
  }
  // D3-1c, dispositions point 16: the lane's account tokens were refused in token mode and the lane agent's token was
  // proven in better-auth (and, in the fresh lane, already refused at the first token-mode start after its issue).
  assert.deepEqual(tokenEvidence.modeBoundary.map(entry => entry.label), fresh ? ["fresh seeded token, first token-mode start", "fresh"] : ["upgraded"]);
  for (const entry of tokenEvidence.modeBoundary) {
    assert.deepEqual([entry.tokenMode.operationsApi, entry.tokenMode.operationsMcp, entry.tokenMode.knowledge, entry.tokenMode.credentialUseRecorded, entry.tokenMode.rowsWritten],
      ["credential_not_accepted_here", "credential_not_accepted_here", "retired route: 404 not_found", false, false]);
  }
  const boundary = tokenEvidence.modeBoundary.at(-1);
  assert.equal(boundary.tokenMode.tokens.length, 3, "The lane agent's token and both new agents' tokens were refused in token mode.");
  assert.deepEqual([boundary.betterAuth.accountId, boundary.betterAuth.operationsKnowledgeTask, boundary.betterAuth.operationsAttachmentPolicy, boundary.betterAuth.knowledge,
    boundary.betterAuth.legacyKnowledge], [oldAgent.id, "resource_not_found", "resource_not_found", "retired route: 404 not_found", "retired (404 route, 410 MCP address, project unchanged)"]);
  assert.equal(boundary.tokenMode.installation.operationsAttachmentPolicy, "served (api, mcp)", "The installation token read the attachment policy on both operations surfaces.");
  for (const mode of ["open", "token"]) for (const surface of ["unix", "cli-socket", "cli-offline", "worker-tls", "mcp", "api-bearer"]) {
    assert(accountEvidence.refusals.some(entry => entry.mode === mode && entry.surfaces.includes(surface)), `${surface}/${mode} account and token refusals`);
  }
  // D3-1d: the provider operations were refused on every surface where they must be, and ran for real in this lane.
  for (const mode of ["open", "token"]) for (const surface of ["worker-tls", "mcp", "api-bearer", "unix", "cli-socket", "cli-offline"]) {
    assert(providerEvidence.refusals.some(entry => entry.mode === mode && entry.surfaces.includes(surface)), `${surface}/${mode} enroll and recover refusals`);
  }
  // The cookie refusal is the no-role human's, who exists in the fresh lane only (accountEvidence.human); the upgraded
  // lane's human is an admin, whose cookie path is providerEvidence.admin, required below in both lanes.
  for (const surface of ["worker-tls", "mcp", "api-bearer", ...(fresh ? ["api-cookie"] : []), "unix", "cli-socket", "cli-offline"]) {
    assert(providerEvidence.refusals.some(entry => entry.mode === "better-auth" && entry.surfaces.includes(surface)), `${surface}/better-auth enroll and recover refusals`);
  }
  assert.equal(providerEvidence.refusals.some(entry => entry.surfaces.includes("api-cookie")), fresh, "Only the fresh lane's no-role human records a cookie refusal.");
  for (const key of ["retired", "operatorFirst", "admin", "selfRecovery", "lastAdmin", "factors", "quarantine"]) assert(providerEvidence[key], `provider evidence: ${key}`);
  assert.equal(providerEvidence.operatorFirst.lane, fresh ? "fresh" : "upgraded");
  assert.equal(providerEvidence.selfRecovery.refusal.effect, "committed", "The self-recovery refusal states that the change committed.");
  await assertNoProviderSecretLeak("end of the lane");
  // D3-1e: the project resources ran on the real SDK client in every mode, for a reader and after its revoke, and every
  // kind of caller probed the removed address.
  for (const label of ["mcp/open", "mcp/token", "mcp/better-auth", "mcp/better-auth reader", "mcp/better-auth role agent zero roles", "mcp/better-auth role agent reader revoked"]) {
    assert(resourceEvidence.some(entry => entry.label === label), `project resources: ${label}`);
  }
  assert.deepEqual(resourceEvidence.filter(entry => entry.fullAuthority === true).map(entry => entry.label), ["mcp/token", "mcp/open"], "Only the installation had full authority.");
  for (const label of ["removed-address/token installation", "removed-address/open installation", "removed-address/token installation diagnostics", "removed-address/better-auth agent"]) {
    assert(removedAddressEvidence.some(entry => entry.label === label), `removed address: ${label}`);
  }
  assert(providerEvidence.leaks.length >= 4 && providerEvidence.leaks.every(entry => entry.found === 0), "Every provider step checked that no password leaked.");
  // D3-1e (#28), D3-3b, D3-7, D3-8a, D3-8b, D3-9, D3-10 and D3-11: every removed client route was probed in every installed mode without a credential, with the
  // mode's accepted bearer, with the installation bearer in better-auth, and with a live provider session (signed in,
  // and the no-role human after the quarantine recovery).
  for (const { path } of RETIRED_CLIENT_ROUTES) {
    const probed = (mode, credential, status, label) => retiredRouteEvidence.some(entry => entry.path === path && entry.mode === mode && entry.credential === credential
      && entry.status === status && (label === undefined || entry.label === label));
    for (const mode of ["open", "token", "better-auth"]) assert(probed(mode, "none", 404), `${path}: no credential in ${mode} mode`);
    assert(probed("token", "installation_token", 404), `${path}: installation bearer in token mode`);
    assert(probed("better-auth", "agent_token", 404), `${path}: agent bearer in better-auth mode`);
    assert(probed("better-auth", "installation_token", 401, "api-installation-bearer/better-auth"), `${path}: installation bearer in better-auth mode`);
    for (const label of ["api-cookie/better-auth", "api-cookie/better-auth/after-quarantine-recovery"]) assert(probed("better-auth", "provider_session", 401, label), `${path}: ${label}`);
  }
  assert.equal(RETIRED_CLIENT_ROUTES.length, 28, "The two D3-1e, four D3-3b, eight D3-7, seven D3-8a, four D3-8b, one D3-9, one D3-10 and one D3-11 routes are probed.");
  assert(retiredRouteEvidence.every(entry => entry.status === retiredRouteStatus(entry.mode, entry.credential)), "No removed client route answered otherwise.");
  // D3-2b and D3-2c: the Knowledge content and attachment operations ran on the operations surfaces in every installed
  // mode, their former names reached nothing, and the agent, human and operator authorities were proven.
  const knowledgeEvidence = knowledgeChecks.evidence;
  assert.deepEqual([knowledgeEvidence.catalogue?.full, knowledgeEvidence.catalogue?.agent], [FULL_TOOLS.length, OPERATION_TOOLS.length], "The catalogue evidence names both catalogues.");
  for (const key of ["network", "socket", "offline"]) {
    assert.deepEqual(knowledgeEvidence[key].map(entry => entry.mode).sort(), ["better-auth", "open", "token"], `Knowledge content ${key} checks ran in every mode.`);
    assert.deepEqual(knowledgeEvidence.attachments.filter(entry => entry.surface === key).map(entry => entry.mode).sort(), ["better-auth", "open", "token"],
      `Knowledge attachment ${key} checks ran in every mode.`);
  }
  assert.deepEqual(knowledgeEvidence.attachments.filter(entry => entry.surface === "network").map(entry => [entry.mode, entry.actor]).sort(),
    [["better-auth", "agent (no role)"], ["open", "installation"], ["token", "installation"]], "The installation used and the zero-role agent was refused every attachment operation.");
  assert(knowledgeEvidence.attachments.every(entry => entry.operations === 5 && (entry.retainedBytes ?? false) === false), "Every attachment check covered the five operations and retained no bytes.");
  assert(knowledgeEvidence.legacy.every(entry => entry.retired === 37 && entry.written === false),
    "The retired route and the removed MCP address refused all 37 legacy Knowledge operations and wrote nothing.");
  for (const label of ["removed-address/token installation", "removed-address/open installation", "removed-address/better-auth agent"]) {
    assert(knowledgeEvidence.legacy.some(entry => entry.label === label), `legacy Knowledge surface: ${label}`);
  }
  assert(knowledgeEvidence.agent?.attachments, "The agent, human and operator Knowledge authorities were proven, attachments included.");
  // D3-3b: the six mutations ran on the installed package, and the worker listener refused them in every mode.
  assert(projectMutationEvidence.installed, "The six project and registration mutations were checked on the installed package.");
  assert.deepEqual(projectMutationEvidence.installed.network.map(entry => entry.operation).sort(), [...PROJECT_MUTATIONS, "registration.detach"].sort(),
    "Every mutation succeeded on an installed surface (detach on two).");
  for (const mode of ["open", "token", "better-auth"]) assert(projectMutationEvidence.worker.some(entry => entry.mode === mode), `worker-tls/${mode}: the six mutations are not served`);
  // D3-7: a real run in every installed mode, the role matrix in better-auth, and no test-run operation offline or on the worker listener.
  assert.deepEqual(testRunEvidence.installation.map(entry => entry.mode).sort(), ["open", "token"], "The installation ran a test in open and token mode.");
  assert(testRunEvidence.roles, "The test-run role matrix ran in better-auth.");
  for (const mode of ["open", "token", "better-auth"]) for (const surface of ["worker", "offline"]) {
    assert(testRunEvidence[surface].some(entry => entry.mode === mode), `${surface}/${mode}: the test-run operations are refused`);
  }
  // D3-8a: the system operations ran in every installed mode and are refused offline and on the worker listener.
  assert.deepEqual(systemEvidence.installation.map(entry => entry.mode).sort(), ["open", "token"], "The installation used the system operations in open and token mode.");
  assert(systemEvidence.roles, "The system role matrix ran in better-auth.");
  for (const mode of ["open", "token", "better-auth"]) for (const surface of ["worker", "offline"]) {
    assert(systemEvidence[surface].some(entry => entry.mode === mode), `${surface}/${mode}: the system operations are refused`);
  }
  // D3-9: the Vault served its roles and survived a key change, and is refused offline and on the worker listener.
  assert(vaultEvidence.roles, "The Vault data flow and key recovery ran in better-auth.");
  for (const mode of ["open", "token", "better-auth"]) for (const surface of ["worker", "offline"]) {
    assert(vaultEvidence[surface].some(entry => entry.mode === mode), `${surface}/${mode}: the Vault operations are refused`);
  }
  // D3-10: the export schedules ran for their owner, stopped with its role, and are refused offline and on the worker listener.
  assert(userBackupEvidence.roles, "The export schedule data flow ran in better-auth.");
  for (const mode of ["open", "token", "better-auth"]) for (const surface of ["worker", "offline"]) {
    assert(userBackupEvidence[surface].some(entry => entry.mode === mode), `${surface}/${mode}: the export schedule operations are refused`);
  }
  // D3-11: the installation backups served the permission alone, are not on the worker listener, and offline take a path.
  assert(backupEvidence.roles, "The installation backups ran in better-auth.");
  for (const mode of ["open", "token", "better-auth"]) for (const surface of ["worker", "offline"]) {
    assert(backupEvidence[surface].some(entry => entry.mode === mode), `${surface}/${mode}: the backup operations are refused`);
    assert(workerRecoveryEvidence[surface].some(entry => entry.mode === mode), `${surface}/${mode}: the worker recovery operations are served offline alone`);
  }
  // D3-12: an installed worker executed one request in every mode, once each across all its restarts.
  assert.deepEqual(Object.keys(remoteEvidence.modes).sort(), ["better-auth", "open", "token"], "The installed worker ran in every mode.");
  assert.equal(await remoteRuns(), 3, "No request was executed again.");
  assert(remoteEvidence.removedCommands && remoteEvidence.protocol && remoteEvidence.exposure && remoteEvidence.modeChange, "The remaining remote verification evidence was collected.");
  for (const mode of ["open", "token", "better-auth"]) for (const listener of ["api", "mcp", "unix", "worker"]) {
    assert(remoteEvidence.notServed.some(entry => entry.listener === listener && entry.mode === mode), `${listener}/${mode}: what the listener does not serve is refused by name`);
  }
  // D3-8b: the event stream ran for every kind of caller and is offered on the API listener alone.
  assert.deepEqual(eventEvidence.installation.map(entry => entry.mode).sort(), ["open", "token"], "The installation subscribed in open and token mode.");
  assert(eventEvidence.accounts, "The accounts subscribed in better-auth.");
  for (const mode of ["open", "token", "better-auth"]) for (const listener of ["mcp", "worker"]) {
    assert(eventEvidence.notServed.some(entry => entry.listener === listener && entry.mode === mode), `${listener}/${mode}: the event stream is not offered`);
  }
  if (oldBackup) assert.deepEqual(knowledgeEvidence.restored.map(entry => entry.label), ["existing-installation", "empty-installation"], "Each restore lane read its task on the operations surfaces.");
  const snapshot = { baseline, oldSchema: before.schema, currentSchema: CURRENT_SCHEMA, communityWithoutProvider: ["token", "open"], ownerContinuity: true, authority,
    oldCredentialsNotWidened: true, restorationQuarantinesAuthority: true, publicBackupRestore: oldBackup ? ["existing-installation", "empty-installation"] : [],
    realRepositories: { lane: repositories.upgradeLinks ? "linked registrations by accepted upgrade links" : "registrations attached to their projects by projects attach (D3-3b)",
      worktrees: { linked: 2, neighbour: 1 }, reads: repositoryEvidence,
      scopedReader: { by: "role.grant reader to an ordinary agent token, then role.revoke", surfaces: ["api-bearer", "mcp"], reads: roleEvidence.scopedReads,
        holderRestrictions: "not exercised: the fixture holds no claim, so holder gating stays covered by unit tests" } },
    projectResources: { endpoint: "/mcp/operations", lane: repositories.upgradeLinks ? "linked (parented projects)" : "attached (parented projects)", callers: resourceEvidence,
      archived: "archived projects participate and are counted per caller in archivedVisible; the fixture archives no project itself", refusal: "JSON-RPC -32000, data = public error" },
    knowledge: knowledgeEvidence,
    projectMutations: { tools: PROJECT_MUTATION_TOOLS, catalogue: { full: FULL_TOOLS.length, agent: OPERATION_TOOLS.length }, registry: REGISTRY_OPERATIONS, ...projectMutationEvidence },
    projectTransfers: projectTransferEvidence,
    testRuns: { tools: TEST_RUN_TOOLS, cli: "test-run OPERATION --input-stdin [--idempotency-key KEY]", ...testRunEvidence },
    system: { tools: SYSTEM_TOOLS, cli: "system OPERATION --input-stdin [--idempotency-key KEY]", ...systemEvidence },
    events: { operation: EVENTS_SUBSCRIBE, ...eventEvidence },
    vault: { tools: VAULT_TOOLS, cli: "vault OPERATION --input-stdin [--idempotency-key KEY]", ...vaultEvidence },
    userBackups: { tools: USER_BACKUP_TOOLS, cli: "user-backup OPERATION --input-stdin [--idempotency-key KEY]", ...userBackupEvidence },
    backups: { tools: BACKUP_TOOLS, offlineOnly: BACKUP_OFFLINE_ONLY, cli: "backup VERB", ...backupEvidence },
    workerRecovery: { offlineOnly: WORKER_RECOVERY_OPERATIONS, cli: "remote-verification inspect|reconcile", reconciledAttempt: "not exercised: it needs a reboot", ...workerRecoveryEvidence },
    projectWaits: { operation: "project.wait", tool: PROJECT_WAIT_TOOL, cli: "projects wait PROJECT_ID --cursor CURSOR [--timeout-ms N] (online only)", seed: WAIT_SEED,
      timeoutsMs: { short: WAIT_SHORT_MS, default: WAIT_DEFAULT_MS, max: WAIT_MAX_MS }, cursors: { binding: "issued per caller binding, never reported",
        issued: waitIssued.size, distinct: new Set(waitIssued.values()).size, sharedPrincipalPairs: WAIT_SHARED_PRINCIPAL.map(pair => pair.join(" = ")) },
      refusals: { api: "the HTTP refusal of a missing project", mcp: "JSON-RPC -32000, data = public error (never an isError result)", cli: "the same public error on stderr" },
      notCovered: "access changes during an open wait, waiter limits, cancellation and shutdown stay with the unit and end-to-end wait tests", ...projectWaitEvidence },
    removedMcpAddress: { address: "/mcp", replacement: "/mcp/operations", formerTools: REMOVED_LEGACY_TOOLS, callers: removedAddressEvidence },
    retiredClientRoutes: { removed: RETIRED_CLIENT_ROUTES.map(({ path, method, replacement }) => ({ path, method, replacement })),
      withoutCookie: "404 after the fixed cookie, credential and boundary refusals, before any credential is read", providerSession: "401, the unknown-route refusal",
      installationBearerInBetterAuth: "401 invalid_credential, the fixed refusal of another mode's credential", answers: RETIRED_ROUTE_ANSWERS, probes: retiredRouteEvidence },
    fenceRecovery: { baselinePreFence: !fresh, ...fenceRecovery },
    operatorProvenance: { author: OPERATOR, methods: { socket: "local_socket", offline: "local_lock" }, ...operatorProvenance },
    accounts: { ...accountEvidence, continuity: ownerContinuity().record.map(({ origin, owners }) => ({ origin, owners })),
      projectGrants: "through role.grant and role.revoke only (evidence.roles); the legacy grant writers are refused" },
    roles: roleEvidence,
    provider: { ...providerEvidence, operations: ["account.enroll", "account.recover"], retiredCommands: ["auth provider enroll", "auth provider recover"] },
    tokens: { ...tokenEvidence, delivered: issuedTokens.length, removedIssuers: "identity issue-agent-token, revoke-token, issue-runtime-credential, rotate-runtime-credential",
      workers: "none: a worker presents the installation token or an agent account's token (D3-12)" },
    remoteVerification: { tools: [...REMOTE_TOOLS, WORKER_REGISTER_TOOL], workerListenerOnly: WORKER_PROTOCOL, cli: "remote-verification submit|list|status|logs|cancel, worker register", ...remoteEvidence },
    coordination: { ...coordinationEvidence, secretForm: "wcs_<session ID>_<64 hex>, never reported", cli: "session open|renew|close over the private socket" },
    durationMs: steps.reduce((sum, entry) => sum + (entry.ms ?? 0), 0) };
  const evidenceText = JSON.stringify(snapshot);
  // D3-3c: project.wait ran for the installation, the zero-role agent, the reader agent and the operator, and the
  // offline CLI refused it in every mode; no issued cursor reached the report or a step.
  const waited = (label, visible) => projectWaitEvidence.probes.some(entry => entry.label === label && entry.visible === visible);
  for (const mode of ["open", "token"]) for (const surface of ["api-bearer", "mcp"]) assert(waited(`${surface}/${mode}`, true), `${surface}/${mode}: the installation waited`);
  for (const surface of ["api-bearer", "mcp"]) {
    assert(waited(`${surface}/better-auth`, false), `${surface}/better-auth: the zero-role agent's wait was refused`);
    assert(waited(`${surface}/better-auth reader`, true), `${surface}/better-auth reader: the reader agent waited`);
  }
  for (const mode of ["open", "token", "better-auth"]) assert(waited(`cli-socket/${mode}`, true), `cli-socket/${mode}: the operator waited`);
  assert.deepEqual(projectWaitEvidence.offline.map(entry => entry.mode).sort(), ["better-auth", "open", "token"], "The offline CLI refused projects wait in every mode.");
  assert(projectWaitEvidence.recheck.length >= 1, "The revoked reader's issued cursor was refused.");
  // Issued cursors are counted per probe, apart from the distinct values: two probes of one durable principal may share
  // a cursor. Cursors are compared only inside boolean checks, so no assertion can print one.
  assert.deepEqual([...waitIssued.keys()].sort(), [...WAIT_VISIBLE_PROBES].sort(), "Exactly the documented visible probes issued a cursor.");
  assert(waitIssued.size === WAIT_VISIBLE_PROBES.length, "Every visible wait issued its cursor.");
  const issuedValues = new Set(waitIssued.values());
  assert(waitCursorNeedles.size === issuedValues.size && [...issuedValues].every(cursor => waitCursorNeedles.has(cursor)), "Every issued cursor is a needle.");
  const mayShare = (left, right) => WAIT_SHARED_PRINCIPAL.some(([a, b]) => (a === left && b === right) || (a === right && b === left));
  for (const [index, left] of WAIT_VISIBLE_PROBES.entries()) for (const right of WAIT_VISIBLE_PROBES.slice(index + 1)) {
    if (!mayShare(left, right)) assert(waitIssued.get(left) !== waitIssued.get(right), `${left} and ${right}: different bindings or controller runs issue different cursors`);
  }
  // In particular each coordination session differs from its mode's API caller on the same project, the reader's
  // MCP session included.
  for (const [session, api] of [["mcp/token", "api-bearer/token"], ["mcp/open", "api-bearer/open"], ["mcp/better-auth reader", "api-bearer/better-auth reader"]]) {
    assert(waitIssued.get(session) !== waitIssued.get(api), `${session}: a coordination session's cursor differs from ${api}`);
  }
  assert(issuedValues.size >= WAIT_VISIBLE_PROBES.length - WAIT_SHARED_PRINCIPAL.length, "Only the shared-principal pairs may share a cursor.");
  for (const needle of waitCursorNeedles) assert(!evidenceText.includes(needle) && !JSON.stringify(steps).includes(needle), "The report carries no issued wait cursor.");
  // D1c-2: every installed mode ran the unix lifecycle and the MCP handle, with a restart in open and token mode.
  assert.deepEqual(coordinationEvidence.unix.map(entry => entry.mode).sort(), ["better-auth", "open", "token"], "The unix coordination lifecycle ran in every mode.");
  assert.deepEqual(coordinationEvidence.mcp.map(entry => entry.mode).sort(), ["better-auth", "open", "token"], "The MCP coordination handle ran in every mode.");
  assert.deepEqual(coordinationEvidence.unix.filter(entry => entry.restart !== null && typeof entry.restart === "object").map(entry => entry.mode).sort(), ["open", "token"]);
  for (const needle of coordinationNeedles) assert(!evidenceText.includes(needle) && !JSON.stringify(steps).includes(needle), "The report carries no coordination secret.");
  for (const needle of tokenNeedles) assert(!evidenceText.includes(needle), "The report carries no delivered token.");
  for (const needle of passwordNeedles) assert(!evidenceText.includes(needle), "The report carries no fixture password.");
  for (const needle of enrollmentNeedles) assert(!evidenceText.includes(needle), "The report carries no enrollment address or name.");
  // D3-2c: the attachment files went to the controller and came back in downloads only; the report names none of their bytes.
  assert(knowledgeChecks.attachmentNeedles.size >= 2 * 7, "Every attachment check built its file.");
  for (const needle of knowledgeChecks.attachmentNeedles) assert(!evidenceText.includes(needle) && !JSON.stringify(steps).includes(needle), "The report carries no attachment bytes.");
  assert.deepEqual([...new Set(operationsMatrix.map(cell => `${cell.surface}/${cell.mode}`))].sort(), [...EXPECTED_OPERATIONS_MATRIX_KEYS].sort());
  report = { result: "passed", steps, source: (await bounded("git", ["rev-parse", "HEAD"], { cwd: repository })).stdout.trim(),
    community: { path: tarball, sha256: communitySha256 }, provider: artifact,
    baseline: { kind: baseline, artifact: baselineArtifact, cliSha256: oldCliSha256 }, evidence: snapshot };
} catch (error) {
  report = failureReport(baseline, steps, error);
  // Also for a failure outside any step: script line numbers and the stage marker only.
  report.failureAt = { lines: scriptLines(error), stage };
  if (startExits.length) report.startExits = startExits.map(({ code, cause }) => ({ code: Number.isSafeInteger(code) ? code : null, cause: cause === "address_in_use" ? cause : "other" }));
  process.exitCode = 1;
} finally {
  let forced = false, graceful = true;
  try { await stop(); } catch { graceful = false; }
  for (const child of [...children]) {
    if (child.exitCode === null && child.signalCode === null) { forced = true; child.kill("SIGKILL"); }
    try { await wait(() => child.exitCode !== null || child.signalCode !== null, 5_000); children.delete(child); }
    catch { graceful = false; }
  }
  cleanupConfirmed = children.size === 0;
  if (!graceful || forced || !cleanupConfirmed) { report.result = "failed"; report.cleanupFailure = true; process.exitCode = 1; }
  // Keep private fixture state if ownership could not be confirmed as ended.
  if (cleanupConfirmed) await rm(root, { recursive: true, force: true });
  report.operationsMatrix = operationsMatrix;
  report.cleanupConfirmed = cleanupConfirmed;
  await mkdir(dirname(reportPath), { recursive: true });
  await writeFile(reportPath, JSON.stringify(report, null, 2) + "\n", { mode: 0o600 });
  console.log(JSON.stringify(report));
}
