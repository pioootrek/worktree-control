import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomUUID, X509Certificate } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { chromium, expect as pwExpect, type Browser, type Page, type Request } from "@playwright/test";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { startControllerFixture, waitFor, type ControllerFixture } from "../support/controller-fixture";
import { writeSyntheticMemberships } from "../support/synthetic-memberships";

/**
 * Real browser against the actual controller in better-auth mode, behind the
 * fixture Caddy on a realistic isolated secure origin. The fixture CA, the
 * `switcher.localhost` mapping and the WebAuthn virtual authenticator are
 * test-only; the controller, provider, cookies and GUI are the real artifacts.
 */
const execFileAsync = promisify(execFile);
const repositoryRoot = resolve(import.meta.dirname, "../..");
const caddyBinary = process.env.CADDY_BIN!;
const maintainerPassword = "fixture-private-gui-maintainer-password-123";
const readerPassword = "fixture-private-gui-reader-password-123";
const operatorPassword = "fixture-private-gui-operator-password-123";
const recoveredPassword = "fixture-private-gui-recovered-password-456";
const maintainerEmail = "maintainer@fixture.invalid";
const readerEmail = "reader@fixture.invalid";
const operatorEmail = "operator@fixture.invalid";

const fixturePasswords = [maintainerPassword, readerPassword, operatorPassword, recoveredPassword];
const PROVIDER_REVISION = /^[0-9a-f]{32}$/;
const ROLE_REVISION = /^[0-9a-f]{32}$/;
/** The project the fixture registration belongs to; the dashboard heads it with exactly this name. */
const runtimeProjectName = "Account runtime project";
/** The contract's reader role on one project, sorted. */
const READER_PERMISSIONS = ["attachments:read", "config:read", "knowledge:read", "logs:read", "project:read", "storage:read", "tests:read"];
const NOT_FOUND = { error: { category: "not_found", status: 404, reason: "resource_not_found", retry: "none" } };
const TERMINAL_PHASES = new Set(["passed", "failed", "cancelled", "timed_out", "interrupted"]);

/**
 * One `account enroll|recover ACCOUNT_ID` of the built CLI (D3-1d), with the JSON object from protected input only
 * (`args` names `--input-stdin` or `--input-file`). The answer is exactly the receipt `{accountId, revision}` of this
 * account with a revision of 32 lowercase hex digits; no password is ever echoed.
 */
async function accountCredential(fixture: ControllerFixture, verb: "enroll" | "recover", accountId: string, args: string[], input?: unknown) {
  const result = await fixture.cliResult(["account", verb, accountId, ...args], input);
  // Checked before any message quotes the output.
  for (const secret of fixturePasswords) expect(result.stdout + result.stderr, `account ${verb} never echoes its input`).not.toContain(secret);
  expect(result.code, `account ${verb}`).toBe(0); expect(result.signal).toBeNull(); expect(result.stderr).toBe("");
  const receipt = JSON.parse(result.stdout) as Record<string, unknown>;
  expect(Reflect.ownKeys(receipt).sort()).toEqual(["accountId", "revision"]);
  expect(receipt).toEqual({ accountId, revision: expect.stringMatching(PROVIDER_REVISION) });
  return receipt as { accountId: string; revision: string };
}

interface RunningProcess { child: ChildProcess; output(): string }

async function freePort(): Promise<number> {
  const server = createServer();
  await new Promise<void>((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolveListen);
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not allocate a fixture port.");
  const port = address.port;
  await new Promise<void>((resolveClose, reject) => server.close(error => error ? reject(error) : resolveClose()));
  return port;
}

async function portOpen(port: number): Promise<boolean> {
  return new Promise(resolveProbe => {
    const socket = createConnection({ host: "127.0.0.1", port });
    const finish = (open: boolean) => { socket.destroy(); resolveProbe(open); };
    socket.setTimeout(300, () => finish(false));
    socket.once("connect", () => finish(true));
    socket.once("error", () => finish(false));
  });
}

function startProcess(executable: string, args: string[], environment: NodeJS.ProcessEnv): RunningProcess {
  let output = "";
  const child = spawn(executable, args, { cwd: repositoryRoot, env: environment, stdio: ["ignore", "pipe", "pipe"] });
  child.stdout?.on("data", chunk => { output += chunk.toString(); });
  child.stderr?.on("data", chunk => { output += chunk.toString(); });
  return { child, output: () => output };
}

async function stopProcess(process: RunningProcess | null): Promise<void> {
  if (!process || process.child.exitCode !== null || process.child.signalCode !== null) return;
  process.child.kill("SIGTERM");
  await waitFor(() => process.child.exitCode !== null || process.child.signalCode !== null ? true : null, 15_000, () => "Fixture process did not stop.");
}

async function createCertificateAuthority(directory: string): Promise<{ certificate: string; key: string }> {
  const certificate = join(directory, "fixture-ca.crt");
  const key = join(directory, "fixture-ca.key");
  await execFileAsync("openssl", [
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", key, "-out", certificate, "-days", "2", "-sha256", "-subj", "/CN=Worktree Control Account Fixture CA",
  ]);
  return { certificate, key };
}

async function createServerCertificate(directory: string, ca: { certificate: string; key: string }): Promise<{ certificate: string; key: string }> {
  const certificate = join(directory, "server.crt");
  const key = join(directory, "server.key");
  const request = join(directory, "server.csr");
  const extensions = join(directory, "server.ext");
  await writeFile(extensions, "basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=DNS:switcher.localhost\n");
  await execFileAsync("openssl", [
    "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
    "-keyout", key, "-out", request, "-sha256", "-subj", "/CN=switcher.localhost",
  ]);
  await execFileAsync("openssl", [
    "x509", "-req", "-in", request, "-CA", ca.certificate, "-CAkey", ca.key,
    "-set_serial", "201", "-out", certificate, "-days", "2", "-sha256", "-extfile", extensions,
  ]);
  return { certificate, key };
}

function caddyfile(options: { publicPort: number; backendPort: number; certificate: string; key: string }): string {
  return `{
  admin off
  auto_https disable_redirects
}

https://switcher.localhost:${options.publicPort} {
  tls ${options.certificate} ${options.key}
  reverse_proxy 127.0.0.1:${options.backendPort} {
    # The account transport pins the exact authority, port included; {host} alone strips it.
    header_up Host {http.request.hostport}
  }
}
`;
}

/** RFC 6238 (SHA-1, 6 digits, 30 s step) for the otpauth URI the enrollment shows. */
function base32Decode(value: string): Buffer {
  const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
  let bits = 0;
  let held = 0;
  const out: number[] = [];
  for (const character of value.replace(/=+$/, "").toUpperCase()) {
    const digit = alphabet.indexOf(character);
    if (digit < 0) throw new Error("Invalid base32 secret.");
    held = (held << 5) | digit;
    bits += 5;
    if (bits >= 8) { out.push((held >> (bits - 8)) & 0xff); bits -= 8; }
  }
  return Buffer.from(out);
}
function totpCode(secret: string, at = Date.now()): string {
  const counter = Buffer.alloc(8);
  counter.writeBigUInt64BE(BigInt(Math.floor(at / 30_000)));
  const digest = createHmac("sha1", base32Decode(secret)).update(counter).digest();
  const offset = digest[digest.length - 1]! & 0xf;
  return String((digest.readUInt32BE(offset) & 0x7fffffff) % 1_000_000).padStart(6, "0");
}

/**
 * The controller consumes one TOTP step per subject and refuses reuse, so every
 * fill presents a strictly newer window with enough room to never straddle a
 * boundary between the fill and the server's verification.
 */
let lastTotpWindow = -1;
async function fillFreshTotp(page: Page, secret: string): Promise<void> {
  for (;;) {
    const now = Date.now(), window = Math.floor(now / 30_000), remain = 30_000 - (now % 30_000);
    if (window > lastTotpWindow && remain > 3_000) {
      lastTotpWindow = window;
      await page.getByLabel("TOTP code").fill(totpCode(secret, now));
      return;
    }
    await page.waitForTimeout(Math.min(remain + 250, 5_000));
  }
}

async function signIn(page: Page, email: string, password: string): Promise<void> {
  await page.getByLabel("Email address").fill(email);
  await page.getByLabel("Password", { exact: true }).fill(password);
  await page.getByRole("button", { name: "Sign in", exact: true }).click();
}

async function signOut(page: Page): Promise<void> {
  await page.getByRole("button", { name: "Sign out" }).click();
  await pwExpect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
}

/** The account work area is open on the Projects tab; it says nothing about which projects the account sees. */
async function onProjects(page: Page, timeout?: number): Promise<void> {
  await pwExpect(page.getByRole("tab", { name: "Projects" })).toHaveAttribute("aria-selected", "true", { timeout });
  await pwExpect(page.getByRole("button", { name: "Sign out" })).toBeVisible();
}

interface PageAnswer { status: number; body: unknown }
/**
 * One same-origin POST that the page itself sends, credentialed only by the HttpOnly provider cookie the
 * browser holds: no header names a credential, nothing is read from storage and no redirect is followed.
 */
async function pagePost(page: Page, path: string, input: unknown): Promise<PageAnswer> {
  return page.evaluate(async ({ target, payload }) => {
    const response = await fetch(target, {
      method: "POST", mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "error",
      headers: { "Content-Type": "application/json", Accept: "application/json" }, body: JSON.stringify(payload),
    });
    const text = await response.text();
    let body: unknown = null;
    try { body = JSON.parse(text); } catch { body = null; }
    return { status: response.status, body };
  }, { target: path, payload: input });
}
type ReadId = "session.describe" | "project.list" | "project.status" | "project.worktrees";
/** One shared operation (`POST /api/operations/{id}`) from the page. */
const operation = (page: Page, id: ReadId, input: object = {}) =>
  pagePost(page, `/api/operations/${id}`, input);
interface GuiRead { status: number; body: unknown; origin: string | null; referer: string | null }
/**
 * The first request the dashboard itself sends for each operation after the action starts, with its answer and the
 * request's own Origin and Referer as the browser sent them. No other header is read, so no credential is captured.
 */
async function guiReads(page: Page, ids: readonly ReadId[], action: () => Promise<unknown>): Promise<GuiRead[]> {
  const waits = ids.map(id => page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === `/api/operations/${id}`, { timeout: 20_000 }));
  const requests = (await Promise.all([action(), ...waits])).slice(1) as Request[];
  return Promise.all(requests.map(async (request, index) => {
    const response = await request.response();
    if (!response) throw new Error(`The dashboard's ${ids[index]} request had no response.`);
    return { status: response.status(), body: await response.json(), origin: await request.headerValue("origin"), referer: await request.headerValue("referer") };
  }));
}
const guiRead = async (page: Page, id: ReadId, action: () => Promise<unknown>) => (await guiReads(page, [id], action))[0]!;
/** Paths of every request the page sends to the deferred runtime routes or the retired identity read. */
function recordRuntimeRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/runtime/") || path === "/api/identity") seen.push(path);
  });
  return seen;
}

interface ClaimAnswer { operation: string; projectId: string; claim: { reservationId: string; worktreePath: string }; startRequested: boolean; error: unknown; replayed: boolean }
/** The scoped run envelope that `enqueue` and `status` answer, and that a changed `wait` carries as `result`. */
interface TestEnvelope {
  schemaVersion: 1; epoch: string; cursor: string; observedAt: string; retryAfterMs: number | null;
  status: { runId: string; projectId: string; presetId: string; worktreePath: string; phase: string; exitCode: number | null };
}
/**
 * One `wait` long poll: not an envelope. A changed answer carries the new envelope as `result` and its cursor; an
 * unchanged one (the poll timed out) only the same cursor. `errorCode` appears only when the waiter budget is spent.
 */
interface WaitAnswer { changed: boolean; result?: TestEnvelope; epoch: string; cursor: string; retryAfterMs: number; errorCode?: string }

describe("account GUI against the real controller over HTTPS", () => {
  let directory = "";
  let emitted = "";
  let fixture: ControllerFixture;
  let caddy: RunningProcess | null = null;
  let browser: Browser | null = null;
  let publicOrigin = "";
  /** The fixture registration: the runtime project of the deferred `/api/runtime/*` routes and their legacy memberships. */
  let registrationId = "";
  /** The registration's parent project, on which project roles are granted. */
  let runtimeProjectId = "";
  let maintainerId = "";
  let readerId = "";
  let operatorId = "";
  let knowledgeProjectId = "";

  beforeAll(async () => {
    const version = await execFileAsync(caddyBinary, ["version"]);
    expect(version.stdout.trim()).toMatch(/^v2\.11\.3(?:\s|$)/);
    directory = await mkdtemp(join(tmpdir(), "worktree-control-account-https-"));
    emitted = await mkdtemp(join(tmpdir(), "account-provider-emitted-"));
    // The proof provider builds exactly as in the provider administration integration test.
    await symlink(join(repositoryRoot, "packages/auth-provider-better-auth-proof/node_modules"), join(emitted, "node_modules"), "dir");
    await execFileAsync(process.execPath, ["node_modules/tsup/dist/cli-default.js", "packages/auth-provider-better-auth-proof/src/index.ts",
      "--format", "esm", "--platform", "node", "--target", "node22", "--out-dir", emitted,
      "--external", "better-auth", "--external", "@better-auth/core", "--external", "kysely",
      "--external", "@better-auth/passkey", "--external", "@better-auth/utils"], { cwd: repositoryRoot, timeout: 30_000 });
    const providerModule = join(emitted, "index.js");
    // The protected entry check refuses group-writable modules regardless of the runner's umask.
    await chmod(providerModule, 0o600);

    const publicPort = await freePort();
    publicOrigin = `https://switcher.localhost:${publicPort}`;
    // Account mode requires --public-url, which the restarts below add; token mode
    // would reject local fixture requests once a public origin is configured.
    fixture = await startControllerFixture(1);
    registrationId = fixture.projects[0]!.id;
    const cli = (args: string[], input?: unknown) => fixture.cliResult(args, input).then(result => {
      expect(result.code, result.stderr).toBe(0);
      return result.stdout.trim() ? JSON.parse(result.stdout) as Record<string, unknown> : {};
    });

    await cli(["auth", "provider", "configure", "--input-stdin"], { module: providerModule, origin: publicOrigin, signingSecret: { kind: "generate" } });
    knowledgeProjectId = ((await cli(["identity", "create-knowledge-project", "--name", "Account knowledge"])).project as { id: string }).id;
    runtimeProjectId = ((await cli(["identity", "create-knowledge-project", "--name", runtimeProjectName])).project as { id: string }).id;
    // Provider readiness alone selects better-auth; a new boot activates it with no account yet.
    expect(await cli(["auth", "mode", "set", "better-auth"])).toMatchObject({ configuredMode: "better-auth", restartRequired: true });
    await fixture.restart(["--public-url", publicOrigin]);
    expect(await cli(["auth", "status"])).toMatchObject({ activeMode: "better-auth", configuredMode: "better-auth", restartRequired: false });
    // The live local operator creates every human through the account operations: no owner, admin or role is implied.
    const createHuman = async () => {
      const { account } = await cli(["account", "create", "human"]) as { account: { accountId: string; kind: string; status: string; enrollment: string } };
      expect(account).toMatchObject({ kind: "human", status: "active", enrollment: "absent" });
      expect((await cli(["account", "get", account.accountId])).account).toMatchObject({ roles: { installation: [], projects: [] } });
      return account.accountId;
    };
    maintainerId = await createHuman();
    readerId = await createHuman();
    operatorId = await createHuman();
    const listed = await cli(["account", "list"]) as { items: Array<{ accountId: string; kind: string; status: string }>; nextCursor: string | null };
    expect(listed.items.map(({ accountId, kind, status }) => ({ accountId, kind, status })).sort((a, b) => a.accountId.localeCompare(b.accountId)))
      .toEqual([maintainerId, readerId, operatorId].sort((a, b) => a.localeCompare(b)).map(accountId => ({ accountId, kind: "human", status: "active" })));
    expect(listed.nextCursor).toBeNull();
    // The retired provider enrollment, recovery and access writers are unknown actions and write nothing
    // (D3-1b, dispositions 11.29 to 11.34; D3-1d).
    const retired = (args: string[], input?: unknown) => fixture.cliResult(["auth", "provider", ...args], input).then(result => {
      for (const secret of fixturePasswords) expect(result.stdout + result.stderr).not.toContain(secret);
      expect(result.code, args.join(" ")).toBe(1); expect(result.signal).toBeNull(); expect(result.stdout).toBe("");
      expect(JSON.parse(result.stderr)).toEqual({ code: "invalid_input", error: "Invalid protected provider administration input." });
    });
    const enrollment = join(directory, "enrollment.json");
    // With a valid private file and a valid stdin body, neither retired form enrolls or recovers the live better-auth human.
    await writeFile(enrollment, JSON.stringify({ email: maintainerEmail, name: "maintainer", password: maintainerPassword }), { mode: 0o600 });
    await retired(["enroll", "--principal-id", maintainerId, "--input-file", enrollment]);
    await retired(["enroll", "--principal-id", maintainerId, "--input-stdin"], { email: maintainerEmail, name: "maintainer", password: maintainerPassword });
    await retired(["recover", "--principal-id", maintainerId, "--input-stdin"], { newPassword: recoveredPassword });
    expect((await cli(["account", "get", maintainerId])).account).toMatchObject({ status: "active", enrollment: "absent" });
    // The live operator enrolls each human through account enroll ID --input-file: the account only as the argument.
    const revisions = new Set<string>();
    for (const [id, email, password] of [[maintainerId, maintainerEmail, maintainerPassword], [readerId, readerEmail, readerPassword], [operatorId, operatorEmail, operatorPassword]] as const) {
      await writeFile(enrollment, JSON.stringify({ email, name: email.split("@")[0], password }), { mode: 0o600 });
      revisions.add((await accountCredential(fixture, "enroll", id, ["--input-file", enrollment])).revision);
      expect((await cli(["account", "get", id])).account).toMatchObject({ status: "active", enrollment: "active" });
    }
    // Each enrollment is its own change.
    expect(revisions.size).toBe(3);
    const runtimeScope = { kind: "runtime-project", id: registrationId }, knowledgeScope = { kind: "knowledge-project", id: knowledgeProjectId };
    await retired(["runtime-access", "list", "--principal-id", maintainerId]);
    await retired(["runtime-access", "set", "--input-stdin"], { principalId: maintainerId, scope: runtimeScope, role: "reader", permissions: ["projects:read"], expectedRevision: 0 });
    await retired(["runtime-access", "revoke", "--input-stdin"], { principalId: maintainerId, scope: runtimeScope, expectedRevision: 1 });
    await retired(["knowledge-access", "list", "--principal-id", operatorId]);
    await retired(["knowledge-access", "set", "--input-stdin"], { principalId: operatorId, scope: knowledgeScope, role: "reader", permissions: ["knowledge:read"], expectedRevision: 0 });
    await retired(["knowledge-access", "revoke", "--input-stdin"], { principalId: operatorId, scope: knowledgeScope, expectedRevision: 1 });
    // No account has default project access; each membership is explicit and differs in scope and rights. The deferred
    // runtime and Knowledge consumers under test still read the legacy memberships (D3-2, D3-4, D3-7), so the stopped,
    // locked fixture installation receives them through the store's own writers, never a raw insert and never a project
    // role. The registration's parent project has no production writer before D3-3: the same stopped pass maps the
    // registration to the runtime project, and project roles are granted later only by role grant.
    await fixture.stop();
    const operatorAll = { scope: runtimeScope, role: "operator",
      permissions: ["projects:read", "claims:manage", "runtime:control", "tests:run", "profiles:select", "config:write"], expectedRevision: 0 };
    const seeded = await writeSyntheticMemberships(fixture.paths, {
      runtime: [
        { principalId: maintainerId, ...operatorAll },
        { principalId: operatorId, ...operatorAll, permissions: ["projects:read", "claims:manage", "runtime:control", "tests:run"] },
        { principalId: readerId, scope: runtimeScope, role: "reader", permissions: ["projects:read"], expectedRevision: 0 },
      ],
      // Only the operator holds a knowledge membership.
      knowledge: [{ principalId: operatorId, scope: knowledgeScope, role: "operator", permissions: ["knowledge:read", "knowledge:write"], expectedRevision: 0 }],
      registrationParents: [{ registrationId, projectId: runtimeProjectId }],
    });
    expect(seeded.registrationParents).toEqual([{ registrationId, projectId: runtimeProjectId, mappingVersion: expect.any(Number) }]);
    // Each compare-and-set from revision 0 also proves the refused retired writers left no membership behind.
    expect(seeded.runtime.map(({ principalId, role, revision, revokedAt }) => ({ principalId, role, revision, revokedAt }))).toEqual([
      { principalId: maintainerId, role: "operator", revision: 1, revokedAt: null },
      { principalId: operatorId, role: "operator", revision: 1, revokedAt: null },
      { principalId: readerId, role: "reader", revision: 1, revokedAt: null },
    ]);
    expect(seeded.knowledge).toMatchObject([{ principalId: operatorId, role: "operator", revision: 1, revokedAt: null }]);
    // The browser proofs start from a fresh boot of the provisioned installation.
    await fixture.restart(["--public-url", publicOrigin]);
    // A legacy membership or a registration's parent implies no project or installation role.
    for (const id of [maintainerId, readerId, operatorId]) {
      expect((await cli(["account", "get", id])).account).toMatchObject({ roles: { installation: [], projects: [] }, adminRevision: "0" });
    }
    for (const id of [runtimeProjectId, knowledgeProjectId]) {
      expect(await cli(["role", "list", id])).toEqual({ projectId: id, revision: "0", items: [], nextCursor: null });
    }
    // The full-authority local read shows the mapping: the registration is the runtime project's only one, not a parentless item.
    const projects = await cli(["projects", "list"]) as { items: Array<{ projectId: string | null; name: string; registrations: Array<{ registrationId: string; name: string }> }>; nextCursor: string | null };
    expect(projects.nextCursor).toBeNull();
    expect(projects.items.filter(item => item.projectId === null)).toEqual([]);
    expect(projects.items.find(item => item.projectId === runtimeProjectId)).toMatchObject({ name: runtimeProjectName, registrations: [{ registrationId, name: "project-a" }] });

    const ca = await createCertificateAuthority(directory);
    const server = await createServerCertificate(directory, ca);
    const backendPort = Number(new URL(fixture.endpoint).port);
    const config = join(directory, "Caddyfile");
    await writeFile(config, caddyfile({ publicPort, backendPort, certificate: server.certificate, key: server.key }));
    const caddyData = join(directory, "caddy-data");
    await mkdir(caddyData);
    caddy = startProcess(caddyBinary, ["run", "--config", config, "--adapter", "caddyfile"], {
      PATH: process.env.PATH, LANG: "C.UTF-8", NODE_ENV: "production", XDG_DATA_HOME: caddyData, XDG_CONFIG_HOME: join(directory, "caddy-config"),
    });
    await waitFor(async () => {
      if (await portOpen(publicPort)) return true;
      if (caddy?.child.exitCode !== null) throw new Error(`Caddy exited early.\n${caddy?.output()}`);
      return null;
    }, 15_000, () => "Caddy did not become ready.");

    const certificate = new X509Certificate(await readFile(server.certificate));
    const spkiHash = createHash("sha256").update(certificate.publicKey.export({ type: "spki", format: "der" })).digest("base64");
    browser = await chromium.launch({
      args: [`--ignore-certificate-errors-spki-list=${spkiHash}`, "--host-resolver-rules=MAP switcher.localhost 127.0.0.1"],
    });
  }, 120_000);

  afterAll(async () => {
    await browser?.close();
    await stopProcess(caddy);
    await fixture?.close();
    if (directory) await rm(directory, { recursive: true, force: true });
    if (emitted) await rm(emitted, { recursive: true, force: true });
  });

  /** The dashboard's own request came from the page: the real Origin, never `null`, and at most the origin as Referer. */
  const fromPage = ({ status, origin, referer }: GuiRead, expected = 200) => {
    expect(status).toBe(expected);
    expect(origin).toBe(publicOrigin);
    expect([null, `${publicOrigin}/`]).toContain(referer);
  };
  /** Legacy runtime and Knowledge memberships confer no project role: the account sees no project through the shared reads. */
  const seesNoProject = async (page: Page, accountId: string) => {
    expect(await operation(page, "session.describe")).toMatchObject({ status: 200, body: {
      actor: { kind: "human", accountId }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [], projects: [], projectsTruncated: false,
    } });
    expect(await operation(page, "project.list", { limit: 100 })).toEqual({ status: 200, body: { items: [], nextCursor: null } });
    for (const id of ["project.status", "project.worktrees"] as const) {
      expect(await operation(page, id, id === "project.status" ? { projectId: runtimeProjectId, compact: false } : { projectId: runtimeProjectId }), id)
        .toMatchObject({ status: 404, body: NOT_FOUND });
    }
  };
  /** Signed out, the cookie no longer reaches any read. */
  const signedOut = async (page: Page) => {
    expect(await operation(page, "project.list", { limit: 100 })).toMatchObject({ status: 401, body: { error: { category: "unauthenticated", status: 401 } } });
  };

  it("runs the password session lifecycle with real cookies and no stored secret", async () => {
    const page = await browser!.newPage();
    const seen = recordRuntimeRequests(page);
    // Only this test's own same-origin requests below reach the deferred runtime routes; the dashboard sends none.
    let direct = 0;
    const runtime = async (route: "mutate" | "tests", input: object) => { direct += 1; return pagePost(page, `/api/runtime/${route}`, input); };
    const main = fixture.projects[0]!.main;
    try {
      await page.goto(publicOrigin);
      await pwExpect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();

      await signIn(page, maintainerEmail, "wrong-password");
      await pwExpect(page.getByText("Sign-in failed. Check the credentials and try again.")).toBeVisible();

      const listed = await guiRead(page, "project.list", () => signIn(page, maintainerEmail, maintainerPassword));
      fromPage(listed);
      expect(listed.body).toEqual({ items: [], nextCursor: null });
      await onProjects(page);
      await pwExpect(page.getByRole("heading", { name: runtimeProjectName, exact: true })).toHaveCount(0);
      // The HttpOnly cookie is the sole authority: nothing is stored or put in the URL.
      expect(await page.evaluate(() => [localStorage.length, sessionStorage.length])).toEqual([0, 0]);
      expect(page.url()).not.toMatch(/token|password/i);
      await seesNoProject(page, maintainerId);
      expect(seen).toEqual([]);

      // Claim, test and release rights still come from the deferred routes' own authority (D3-4, D3-7): the legacy
      // operator membership, through the same cookie, on the actual worktree and preset the controller discovers.
      const presets = await runtime("tests", { operation: "presets", projectId: registrationId });
      expect(presets.status).toBe(200);
      const tree = (presets.body as Array<{ worktreePath: string; presets: Array<{ id: string; timeoutMs: number }> }>).find(entry => entry.worktreePath === main);
      const presetId = tree?.presets.find(preset => /(?:^|:)test$/.test(preset.id))?.id;
      expect(presetId, "the fixture's passing test preset on its main worktree").toBeTruthy();

      // The full-authority local read of the registration's claim relation: `other` for any held claim, else `none`.
      const claimState = async () => {
        const result = await fixture.cliResult(["projects", "list"]);
        expect(result.code, result.stderr).toBe(0);
        const listed = JSON.parse(result.stdout) as { items: Array<{ projectId: string | null; registrations: Array<{ registrationId: string; claim: string }> }> };
        return listed.items.find(item => item.projectId === runtimeProjectId)?.registrations.find(entry => entry.registrationId === registrationId)?.claim;
      };
      expect(await claimState(), "no claim before this proof").toBe("none");
      // A claim this proof took and has not released, and a run it queued that has not finished: a failure below
      // cancels and releases them, so later tests start from no claim, and then reports the original failure.
      let held: string | null = null, unfinished: string | null = null;
      try {
        const claimed = await runtime("mutate", { operation: "claim", projectId: registrationId, idempotencyKey: randomUUID(), worktreePath: main, reason: "GUI HTTPS proof", ttlSeconds: 1800, start: false });
        const taken = (claimed.body as { claim?: { reservationId?: unknown } } | null)?.claim?.reservationId;
        held = typeof taken === "string" ? taken : null;
        expect(claimed).toMatchObject({ status: 200, body: { operation: "claim", projectId: registrationId, claim: { worktreePath: main }, startRequested: false, error: null, replayed: false } });
        const { reservationId } = (claimed.body as ClaimAnswer).claim;
        expect(reservationId).toMatch(/^[0-9a-f-]{36}$/);
        expect(await claimState(), "the claim is held").toBe("other");
        expect(await runtime("mutate", { operation: "renew", projectId: registrationId, idempotencyKey: randomUUID(), reservationId, ttlSeconds: 1800 }))
          .toMatchObject({ status: 200, body: { operation: "renew", projectId: registrationId, claim: { reservationId, worktreePath: main }, replayed: false } });

        const enqueued = await runtime("tests", { operation: "enqueue", projectId: registrationId, worktreePath: main, presetId, idempotencyKey: randomUUID(), reservationId });
        const queuedRun = (enqueued.body as { status?: { runId?: unknown } } | null)?.status?.runId;
        unfinished = typeof queuedRun === "string" ? queuedRun : null;
        expect(enqueued).toMatchObject({ status: 200, body: { schemaVersion: 1, epoch: expect.any(String), cursor: expect.any(String), observedAt: expect.any(String),
          status: { runId: expect.stringMatching(/^[0-9a-f-]{36}$/), projectId: registrationId, presetId, worktreePath: main } } });
        let envelope = enqueued.body as TestEnvelope;
        const runId = envelope.status.runId;
        let cursor = envelope.cursor;
        // Each wait is a bounded long poll on the run's own cursor; no fixed sleep.
        for (const deadline = Date.now() + 45_000; !TERMINAL_PHASES.has(envelope.status.phase);) {
          expect(Date.now(), "the test run reached a terminal phase").toBeLessThan(deadline);
          const next = await runtime("tests", { operation: "wait", runId, projectId: registrationId, cursor, timeoutMs: 10_000 });
          expect(next.status, "wait").toBe(200);
          const answer = next.body as WaitAnswer;
          // This proof's only waiter never meets the waiter budget, so no answer names an error code.
          if (answer.changed) {
            expect(Reflect.ownKeys(answer).sort(), "a changed wait").toEqual(["changed", "cursor", "epoch", "result", "retryAfterMs"]);
            expect(answer.cursor).not.toBe(cursor);
            expect(answer.result).toMatchObject({ schemaVersion: 1, epoch: answer.epoch, cursor: answer.cursor,
              status: { runId, projectId: registrationId, presetId, worktreePath: main } });
            envelope = answer.result!;
          } else {
            expect(answer, "an unchanged wait").toEqual({ changed: false, epoch: envelope.epoch, cursor, retryAfterMs: expect.any(Number) });
          }
          cursor = answer.cursor;
        }
        unfinished = null;
        expect(envelope.status).toMatchObject({ runId, projectId: registrationId, presetId, worktreePath: main, phase: "passed", exitCode: 0 });

        expect(await runtime("mutate", { operation: "release", projectId: registrationId, idempotencyKey: randomUUID(), reservationId }))
          .toMatchObject({ status: 200, body: { operation: "release", projectId: registrationId, reservationId, released: true, replayed: false } });
        held = null;
        expect(await claimState(), "the clean release left no claim").toBe("none");
      } catch (error) {
        // Best effort only: a cleanup failure is noted, never thrown in place of the original failure.
        const cleanup = async (step: string, input: object, route: "mutate" | "tests") => {
          try {
            const answer = await runtime(route, input);
            if (answer.status !== 200) console.error(`Cleanup ${step} answered ${answer.status}.`);
          } catch (cleanupError) { console.error(`Cleanup ${step} failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`); }
        };
        if (unfinished) await cleanup("cancel", { operation: "cancel", runId: unfinished, projectId: registrationId }, "tests");
        if (held) await cleanup("release", { operation: "release", projectId: registrationId, idempotencyKey: randomUUID(), reservationId: held }, "mutate");
        throw error;
      }
      // None of it was a dashboard request, and none of it conferred a project role.
      expect(seen.length).toBe(direct);
      expect(seen.every(path => path === "/api/runtime/mutate" || path === "/api/runtime/tests")).toBe(true);
      await seesNoProject(page, maintainerId);

      await signOut(page);
      await signedOut(page);
      await page.reload();
      await pwExpect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
    } finally {
      await page.close();
    }
  }, 120_000);

  it("shows a granted reader the real project, then nothing once the grant is revoked", async () => {
    const page = await browser!.newPage();
    const seen = recordRuntimeRequests(page);
    const { main, alternate, port } = fixture.projects[0]!;
    const heading = () => page.getByRole("heading", { name: runtimeProjectName, exact: true });
    const status = () => operation(page, "project.status", { projectId: runtimeProjectId, compact: false });
    const worktrees = () => operation(page, "project.worktrees", { projectId: runtimeProjectId });
    try {
      await page.goto(publicOrigin);
      // Before any grant the legacy reader membership shows nothing.
      const before = await guiRead(page, "project.list", () => signIn(page, readerEmail, readerPassword));
      fromPage(before);
      expect(before.body).toEqual({ items: [], nextCursor: null });
      await onProjects(page);
      await pwExpect(heading()).toHaveCount(0);
      await seesNoProject(page, readerId);

      // An ordinary reader grant by the live operator; the same session sees it on its next read.
      const grant = await fixture.cliResult(["role", "grant", runtimeProjectId, readerId, "reader", "--expected-revision", "0"]);
      expect(grant.code, grant.stderr).toBe(0);
      const granted = JSON.parse(grant.stdout) as { revision: string };
      expect(granted).toEqual({ projectId: runtimeProjectId, accountId: readerId, role: "reader", granted: true, changed: true, revision: expect.stringMatching(ROLE_REVISION) });

      // The reloaded dashboard lists the project and reads its status through the same cookie.
      const [listed, shown] = await guiReads(page, ["project.list", "project.status"], () => page.reload());
      fromPage(listed!); fromPage(shown!);
      const registration = { registrationId, name: "project-a", port, phase: "stopped", claim: "none" };
      expect(listed!.body).toMatchObject({ nextCursor: null, items: [{ projectId: runtimeProjectId, name: runtimeProjectName, status: "active", registrationsTruncated: false, registrations: [registration] }] });
      expect((listed!.body as { items: unknown[] }).items).toHaveLength(1);
      const statusBody = { projectId: runtimeProjectId, name: runtimeProjectName, status: "active", writable: false, compact: false, registrationsTruncated: false,
        registrations: [{ ...registration, managedServer: expect.any(Boolean) }] };
      expect(shown!.body).toMatchObject(statusBody);
      await pwExpect(heading()).toBeVisible();
      await pwExpect(page.getByRole("heading", { name: "project-a", exact: true })).toBeVisible();

      // The real identity and the reader's exact rights, with no installation permission and no wider project right.
      const described = await operation(page, "session.describe");
      expect(described).toMatchObject({ status: 200, body: { actor: { kind: "human", accountId: readerId }, mode: "better-auth", listener: "api", fullAuthority: false, installationPermissions: [], projectsTruncated: false } });
      const visible = (described.body as { projects: Array<{ projectId: string; permissions: string[] }> }).projects;
      expect(visible.map(({ projectId, permissions }) => ({ projectId, permissions: [...permissions].sort() }))).toEqual([{ projectId: runtimeProjectId, permissions: READER_PERMISSIONS }]);
      // Status releases no claim holder without claims:manage and no Knowledge write without knowledge:write.
      const read = await status();
      expect(read).toMatchObject({ status: 200, body: statusBody });
      for (const answer of [read.body, shown!.body] as Array<{ registrations: object[] }>) {
        expect(answer.registrations).toHaveLength(1);
        expect(answer.registrations[0]).not.toHaveProperty("claimHolder");
      }

      // The dashboard discovers the actual worktrees of the registration on request.
      const discovered = await guiRead(page, "project.worktrees", () => page.getByRole("button", { name: "Load worktrees" }).click());
      fromPage(discovered);
      expect(discovered.body).toMatchObject({ projectId: runtimeProjectId, registrationsTruncated: false, registrations: [{ registrationId, discovery: "complete", worktreesTruncated: false }] });
      const paths = (discovered.body as { registrations: Array<{ worktrees: Array<{ path: string }> }> }).registrations[0]!.worktrees.map(tree => tree.path);
      expect([...paths].sort()).toEqual([main, alternate].sort());
      await pwExpect(page.getByText(alternate).first()).toBeVisible();

      // Reading confers nothing else, and the dashboard infers no claim, control or test right.
      for (const name of ["Claim", "Renew", "Release", "Start", "Stop", "Restart", "Run"]) {
        await pwExpect(page.getByRole("button", { name, exact: true }), name).toHaveCount(0);
      }
      await pwExpect(page.getByRole("heading", { name: "Tests" })).toHaveCount(0);
      await pwExpect(page.getByRole("heading", { name: "Configuration" })).toHaveCount(0);

      // Revocation by the live operator invalidates the visible project on the dashboard's next read.
      const revoke = await fixture.cliResult(["role", "revoke", runtimeProjectId, readerId, "reader", "--expected-revision", granted.revision]);
      expect(revoke.code, revoke.stderr).toBe(0);
      expect(JSON.parse(revoke.stdout)).toEqual({ projectId: runtimeProjectId, accountId: readerId, role: "reader", granted: false, changed: true,
        revision: expect.stringMatching(ROLE_REVISION) });
      // The view on screen is now stale. Whichever read sees the revocation first (the detail's own status poll or this
      // refresh), the dashboard's next list is empty and it drops the project and the worktrees it showed.
      const refreshed = await guiRead(page, "project.list", () => page.getByRole("button", { name: "Refresh", exact: true }).click());
      fromPage(refreshed);
      expect(refreshed.body).toEqual({ items: [], nextCursor: null });
      await pwExpect(heading()).toHaveCount(0);
      await pwExpect(page.getByRole("heading", { name: "project-a", exact: true })).toHaveCount(0);
      await pwExpect(page.getByRole("button", { name: "Load worktrees" })).toHaveCount(0);
      await pwExpect(page.getByText(alternate)).toHaveCount(0);
      // No stale read survives: the same cookie is refused exactly as for a project that does not exist.
      expect(await status()).toMatchObject({ status: 404, body: NOT_FOUND });
      expect(await worktrees()).toMatchObject({ status: 404, body: NOT_FOUND });
      await seesNoProject(page, readerId);
      expect(await fixture.cliResult(["role", "list", runtimeProjectId]).then(result => JSON.parse(result.stdout)))
        .toMatchObject({ projectId: runtimeProjectId, items: [], nextCursor: null });

      // The dashboard never asked the deferred runtime routes or the retired identity read.
      expect(seen).toEqual([]);
      // Probe the retired paths explicitly through Caddy with the same signed-in browser.
      const refused = { status: 401, body: { code: "invalid_credential" } };
      expect(await page.evaluate(async () => {
        const response = await fetch("/api/identity", {
          mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "error",
        });
        return { status: response.status, body: await response.json() };
      })).toEqual(refused);
      expect(await pagePost(page, "/api/runtime/read", { operation: "list-projects" })).toEqual(refused);
      expect(await operation(page, "project.list")).toEqual({ status: 200, body: { items: [], nextCursor: null } });
      expect(seen).toEqual(["/api/identity", "/api/runtime/read"]);
      await signOut(page);
      await signedOut(page);
    } finally {
      await page.close();
    }
  }, 90_000);

  it("enrolls TOTP and a passkey, survives recovery and denies the revoked session", async () => {
    const page = await browser!.newPage();
    try {
      await page.goto(publicOrigin);
      // Real TOTP self-service enrollment, then the session ends by contract.
      await signIn(page, operatorEmail, operatorPassword);
      await onProjects(page);
      await page.getByRole("tab", { name: "Security" }).click();
      await page.getByLabel("Confirm with password").fill(operatorPassword);
      await page.getByRole("button", { name: "Enable TOTP" }).click();
      const uri = await page.getByLabel("Authenticator app URI").inputValue();
      const secret = new URL(uri).searchParams.get("secret");
      expect(secret).toBeTruthy();
      await fillFreshTotp(page, secret!);
      await page.getByRole("button", { name: "Verify" }).click();
      await pwExpect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
      await pwExpect(page.getByText("TOTP was enabled. Sign in again.")).toBeVisible();

      // Password sign-in now returns the real TOTP challenge.
      await signIn(page, operatorEmail, operatorPassword);
      await pwExpect(page.getByRole("heading", { name: "Verification code" })).toBeVisible();
      await fillFreshTotp(page, secret!);
      await page.getByRole("button", { name: "Verify" }).click();
      // Reauthentication preserves the URL-selected Security tab.
      await pwExpect(page.getByRole("tab", { name: "Security" })).toHaveAttribute("aria-selected", "true");
      await page.getByRole("tab", { name: "Projects" }).click();
      await onProjects(page);
      // Neither the legacy runtime operator membership nor the Knowledge membership is a project role: no project,
      // no configuration panel.
      await seesNoProject(page, operatorId);
      await pwExpect(page.getByRole("heading", { name: runtimeProjectName, exact: true })).toHaveCount(0);
      await pwExpect(page.getByRole("heading", { name: "Configuration" })).toHaveCount(0);
      // The operator's human knowledge membership flows through the same session cookie.
      await page.getByRole("tab", { name: "Knowledge" }).click();
      await pwExpect(page.getByLabel("Knowledge project", { exact: true })).toHaveValue(knowledgeProjectId);
      await page.getByRole("tab", { name: "Projects" }).click();

      // Real WebAuthn enrollment through a virtual authenticator.
      const cdp = await page.context().newCDPSession(page);
      await cdp.send("WebAuthn.enable");
      const { authenticatorId } = await cdp.send("WebAuthn.addVirtualAuthenticator", {
        options: { protocol: "ctap2", transport: "internal", hasResidentKey: true, hasUserVerification: true, isUserVerified: true },
      }) as { authenticatorId: string };
      await page.getByRole("tab", { name: "Security" }).click();
      await page.getByRole("button", { name: "Register a passkey" }).click();
      await pwExpect(page.getByText("Passkey created. Confirm it to finish registration.")).toBeVisible({ timeout: 20_000 });
      await page.getByRole("button", { name: "Confirm passkey" }).click();
      await pwExpect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible({ timeout: 20_000 });
      await pwExpect(page.getByText("The passkey was registered. Sign in again.")).toBeVisible();

      await page.getByRole("button", { name: "Sign in with a passkey" }).click();
      await pwExpect(page.getByRole("tab", { name: "Security" })).toHaveAttribute("aria-selected", "true", { timeout: 20_000 });
      await page.getByRole("tab", { name: "Projects" }).click();
      await onProjects(page, 20_000);
      await cdp.send("WebAuthn.removeVirtualAuthenticator", { authenticatorId });

      // Recovery replaces the password and revokes every subject session immediately.
      // The live owner still runs better-auth; recovery is account recover ID --input-stdin, preserving factors by default.
      const status = await fixture.cliResult(["auth", "status"]);
      expect(status.code, "auth status").toBe(0);
      expect(JSON.parse(status.stdout)).toMatchObject({ activeMode: "better-auth", configuredMode: "better-auth", restartRequired: false });
      await accountCredential(fixture, "recover", operatorId, ["--input-stdin"], { newPassword: recoveredPassword });
      // The provider's in-memory sign-in rate limit (5/60s per client) is spent by the
      // earlier lifecycle proofs; a restart also proves the recovered password is durable.
      await fixture.restart(["--public-url", publicOrigin]);
      await page.reload();
      await pwExpect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
      const [denied] = await Promise.all([
        page.waitForResponse(response => response.url().includes("/api/auth/sign-in"), { timeout: 20_000 }),
        signIn(page, operatorEmail, operatorPassword),
      ]);
      // The revoked password is denied as a credential, never as a rate-limit artifact.
      expect(denied.status()).toBe(401);
      await pwExpect(page.getByText("Sign-in failed. Check the credentials and try again.")).toBeVisible({ timeout: 15_000 });
      await signIn(page, operatorEmail, recoveredPassword);
      await pwExpect(page.getByRole("heading", { name: "Verification code" })).toBeVisible();
      await fillFreshTotp(page, secret!);
      await page.getByRole("button", { name: "Verify" }).click();
      await onProjects(page);
      expect(await operation(page, "session.describe")).toMatchObject({ status: 200, body: { actor: { kind: "human", accountId: operatorId }, projects: [] } });
    } finally {
      await page.close();
    }
  }, 240_000);
});
