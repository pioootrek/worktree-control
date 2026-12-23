import { execFile, spawn, type ChildProcess } from "node:child_process";
import { createHash, createHmac, randomUUID, X509Certificate } from "node:crypto";
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { promisify } from "node:util";

import { chromium, expect as pwExpect, type Browser, type BrowserContext, type Page, type Request } from "@playwright/test";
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
/** The fixture registration's name; the account dashboard heads it with exactly this name, one level below its project. */
const registrationName = "project-a";
/**
 * The project the fixture registration belongs to. The fixture creates both with one `project.create` (D3-3b), which
 * names the project after its registration, so the account dashboard tells them apart only by heading level: the
 * project is an h2, each of its registrations an h3.
 */
const runtimeProjectName = registrationName;
/** The Knowledge-only project; only the operator holds a legacy Knowledge membership on it. */
const knowledgeProjectName = "Account knowledge";
/** The task the local operator seeds there through the CLI, before any browser session. */
const knowledgeTaskTitle = "Account browser seeded task";
const knowledgeTaskDescription = "Seeded by the local operator through the Knowledge CLI before any browser session.";
/** The contract's reader role on one project, sorted. */
const READER_PERMISSIONS = ["attachments:read", "config:read", "knowledge:read", "logs:read", "project:read", "storage:read", "tests:read"];
/** The contract's operator role on one project, sorted: claims and runtime control, never `runtime:administer`. */
const OPERATOR_PERMISSIONS = [...READER_PERMISSIONS, "attachments:write", "claims:manage", "knowledge:write", "profiles:select", "runtime:control", "tests:run"].sort();
/** The refusal of the removed `identity` command (D3-3b), whatever its action, on stderr. */
const IDENTITY_REMOVED = "The identity command was removed. Use projects create --name NAME for a project, and the account, role and admin-role commands for accounts and roles.";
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
/**
 * The Projects view this visit mounted has shown its empty list. It shows that only after its own first list answered
 * successfully, and that list follows the tab binding's open and confirmation, so none of them is still in flight to
 * contend with a read the test sends next.
 */
async function listsNoProject(page: Page, timeout?: number): Promise<void> {
  await pwExpect(page.getByText("No project is available to this account.", { exact: true })).toBeVisible({ timeout });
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
type ReadId = "session.describe" | "project.list" | "project.status" | "project.worktrees" | "test_preset.list" | "knowledge.tasks" | "knowledge.task";
/** One shared operation (`POST /api/operations/{id}`) from the page. */
const operation = (page: Page, id: ReadId, input: object = {}) =>
  pagePost(page, `/api/operations/${id}`, input);
// Tab coordination (D1c-2) ----------------------------------------------------------------------------------------
/** The dashboard's one tab storage entry while signed in: the tab's coordination binding. */
const COORDINATION_STORAGE_KEY = "worktree-control.coordination.v1";
const COORDINATION_HEADER = "coordination-session";
const OPERATIONS = "/api/operations/";
const LIFECYCLE = `${OPERATIONS}coordination.`;
const OPEN = `${OPERATIONS}coordination.open`, RENEW = `${OPERATIONS}coordination.renew`, CLOSE = `${OPERATIONS}coordination.close`;
const LIST = `${OPERATIONS}project.list`, DESCRIBE = `${OPERATIONS}session.describe`;
/** The project reads the dashboard binds: the list pages and the project's status and worktrees. */
const BOUND_READS: ReadonlySet<string> = new Set([LIST, `${OPERATIONS}project.status`, `${OPERATIONS}project.worktrees`]);
/** Every Knowledge operation on the operations surface (D3-2b) starts with this path. */
const KNOWLEDGE_OPERATIONS = `${OPERATIONS}knowledge.`;
const SESSION_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const DIGEST = /^[0-9a-f]{64}$/;
/** The refusals of a stale or wrong presentation that the controller releases (D1c-2). */
const STALE_REASONS = ["coordination_session_changed", "coordination_session_not_live", "invalid_coordination_session"];

/**
 * A coordination secret as this test keeps it: the public session ID it names and a SHA-256 digest of the whole value.
 * The value itself is reduced at once and never kept, compared or printed.
 */
interface Binding { sessionId: string; digest: string }
/** The presentation of one request: none, a well-formed secret, or anything else. */
type Presentation = Binding | "malformed" | null;
function bindingOf(secret: unknown): Binding | "malformed" {
  if (typeof secret !== "string") return "malformed";
  const match = /^wcs_([0-9a-f-]{36})_[0-9a-f]{64}$/.exec(secret);
  if (!match || !SESSION_ID.test(match[1]!)) return "malformed";
  return { sessionId: match[1]!, digest: createHash("sha256").update(secret, "utf8").digest("hex") };
}
const presentationOf = (value: string | null | undefined): Presentation => value === null || value === undefined ? null : bindingOf(value);

/**
 * One request of the context to the operations or the provider routes: the page that sent it, its path and presentation,
 * and for a lifecycle request its body (always `{}`, never a credential) and the status Playwright saw it answered with.
 * No other header and no body of an answer is read here, so no cookie, password or secret is captured. Chromium may no
 * longer hold a lifecycle answer's body when Playwright asks for it (`observeGuiReads`); its page keeps a reduced copy
 * instead (`observeLifecycle`).
 */
interface Sent { page: Page | null; path: string; session: Presentation; body: string | null; status: Promise<number | null> | null }
function recordRequests(context: BrowserContext): Sent[] {
  const sent: Sent[] = [];
  context.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith(OPERATIONS) && !path.startsWith("/api/auth/")) return;
    let page: Page | null;
    try { page = request.frame().page(); } catch { page = null; }
    const lifecycle = path.startsWith(LIFECYCLE);
    const status = !lifecycle ? null : request.response().then(response => response ? response.status() : null).catch(() => null);
    sent.push({ page, path, session: presentationOf(request.headers()[COORDINATION_HEADER]), body: lifecycle ? request.postData() : null, status });
  });
  return sent;
}
const lifecycleOf = (sent: Sent[], page: Page) => sent.filter(entry => entry.page === page && entry.path.startsWith(LIFECYCLE));

/** Where each document keeps its reduced copies of the dashboard's open and renew answers (`observeLifecycle`). */
const LIFECYCLE_OBSERVER = "__lifecycleObserver";
/** The exact keys, sorted, of a successful answer of each observed lifecycle operation. */
const LIFECYCLE_KEYS: Readonly<Record<string, readonly string[]>> = { [OPEN]: ["expiresAt", "secret", "sessionId"], [RENEW]: ["expiresAt", "sessionId"] };
/**
 * A lifecycle answer as its page reduced it: `unread` when no copy of the body could be read, `invalid` when it is not a
 * JSON object, otherwise whether its keys are exactly the operation's, its session ID and deadline when each is
 * well-formed (else null), and its secret (null when absent) reduced to its binding or `malformed`. No other value of
 * the answer is kept.
 */
type LifecycleBody = "pending" | "unread" | "invalid" | { exactKeys: boolean; sessionId: string | null; expiresAt: string | null; secret: Binding | "malformed" | null };
interface LifecycleCopy { path: string; input: "{}" | "other"; session: Presentation; status: number | null; body: LifecycleBody }
interface ObservedLifecycle extends LifecycleCopy { seq: number; done: Promise<void> }
interface LifecycleObserver { document: string; seq: number; entries: ObservedLifecycle[] }
/**
 * Before the dashboard's own scripts, every document of `context` keeps a reduced copy of each open and renew it sends
 * (POST, same origin) from a `Response.clone()` of the answer. The page still gets the very promise and response
 * `fetch` returned, and no request is added or changed. Each copy is reduced in the page as soon as it is read: the
 * presented `Coordination-Session` and an answered secret to their binding (a SHA-256 digest computed with
 * `crypto.subtle`), the request body to whether it is exactly `{}`, and the answer to `LifecycleBody`. No raw body,
 * secret or other text of the answer is kept or leaves the page. A document keeps its newest 64.
 */
async function observeLifecycle(context: BrowserContext): Promise<void> {
  await context.addInitScript(({ key, keys, header, keep }) => {
    const original = window.fetch;
    const observer: LifecycleObserver = { document: `${performance.timeOrigin}:${Math.random()}`, seq: 0, entries: [] };
    (window as unknown as Record<string, unknown>)[key] = observer;
    const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
    const instant = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
    /** A secret becomes the public session ID it names and its digest; any other value is only `malformed`. */
    const reduce = async (secret: unknown): Promise<Binding | "malformed"> => {
      if (typeof secret !== "string") return "malformed";
      const match = /^wcs_([0-9a-f-]{36})_[0-9a-f]{64}$/.exec(secret);
      if (!match || !uuid.test(match[1]!)) return "malformed";
      const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret));
      return { sessionId: match[1]!, digest: Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, "0")).join("") };
    };
    window.fetch = function (this: unknown, ...args: [RequestInfo | URL, RequestInit?]): Promise<Response> {
      const answer = Reflect.apply(original, this, args) as Promise<Response>;
      try {
        const [input, init] = args;
        // The page's own Request; this file's `Request` is Playwright's type.
        const request = input instanceof globalThis.Request ? input : null;
        const url = new URL(request ? request.url : String(input), location.href);
        const expected = Object.hasOwn(keys, url.pathname) ? keys[url.pathname]! : null;
        if ((init?.method ?? request?.method ?? "GET").toUpperCase() === "POST" && url.origin === location.origin && expected) {
          const entry: ObservedLifecycle = { seq: ++observer.seq, path: url.pathname, input: init?.body === "{}" ? "{}" : "other",
            session: "malformed", status: null, body: "pending", done: Promise.resolve() };
          let presented: Promise<Presentation>;
          try {
            const value = new Headers(init?.headers ?? request?.headers).get(header);
            presented = value === null ? Promise.resolve(null) : reduce(value);
          } catch { presented = Promise.resolve("malformed"); }
          // Registered before the page's own continuation, so the clone is taken before the page reads the body.
          const body = answer.then(response => { entry.status = response.status; return response.clone().text(); })
            .then(async text => {
              let record: Record<string, unknown> | null = null;
              try {
                const value: unknown = JSON.parse(text);
                if (typeof value === "object" && value !== null && !Array.isArray(value)) record = value as Record<string, unknown>;
              } catch { record = null; }
              if (!record) { entry.body = "invalid"; return; }
              const names = Object.keys(record).sort();
              const { sessionId, expiresAt } = record;
              entry.body = {
                exactKeys: names.length === expected.length && names.every((name, index) => name === expected[index]),
                sessionId: typeof sessionId === "string" && uuid.test(sessionId) ? sessionId : null,
                expiresAt: typeof expiresAt === "string" && instant.test(expiresAt) ? expiresAt : null,
                secret: Object.hasOwn(record, "secret") ? await reduce(record.secret) : null,
              };
            })
            .catch(() => { entry.body = "unread"; });
          entry.done = Promise.all([presented.then(value => { entry.session = value; }, () => { entry.session = "malformed"; }), body]).then(() => undefined);
          observer.entries.push(entry);
          if (observer.entries.length > keep) observer.entries.shift();
        }
      } catch { /* The observer never changes what the page sees. */ }
      return answer;
    };
  }, { key: LIFECYCLE_OBSERVER, keys: LIFECYCLE_KEYS, header: COORDINATION_HEADER, keep: 64 });
}
/** The current document and how many opens and renews it has sent, or null before the observer runs. */
const lifecycleMark = (page: Page): Promise<ObserverMark | null> => page.evaluate(key => {
  const observer = (window as unknown as Record<string, LifecycleObserver | undefined>)[key];
  return observer ? { document: observer.document, seq: observer.seq } : null;
}, LIFECYCLE_OBSERVER);
/**
 * The page's reduced copies, in order and once complete, of the opens and renews its current document sent after
 * `mark` (in a document that started after the mark, all of them), or null before the observer runs.
 */
const observedLifecycle = (page: Page, mark: ObserverMark | null): Promise<LifecycleCopy[] | null> => page.evaluate(async ({ key, after }) => {
  const observer = (window as unknown as Record<string, LifecycleObserver | undefined>)[key];
  if (!observer) return null;
  const since = after !== null && after.document === observer.document ? after.seq : 0;
  const entries = observer.entries.filter(entry => entry.seq > since);
  await Promise.all(entries.map(entry => entry.done));
  return entries.map(({ path, input, session, status, body }) => ({ path, input, session, status, body }));
}, { key: LIFECYCLE_OBSERVER, after: mark });

/** An open or renew answer: the status Playwright saw and the page's reduced copy of the same request's body. */
interface LifecycleAnswer { status: number | null; body: LifecycleBody }
/**
 * The answers of the opens and renews `page` sent in `sent`, in order, where `mark` was taken with `sent`'s start. The
 * dashboard sends one lifecycle request at a time, so its document's copies since the mark come in the same order;
 * each pair must agree on path, presentation, input and status, so no answer of another request is taken. A copy the
 * document sent after `sent` was taken is not used.
 */
async function lifecycleAnswers(sent: Sent[], page: Page, mark: ObserverMark | null): Promise<LifecycleAnswer[]> {
  const calls = sent.filter(entry => entry.page === page && Object.hasOwn(LIFECYCLE_KEYS, entry.path));
  const statuses = await Promise.all(calls.map(call => call.status));
  const copies = await observedLifecycle(page, mark);
  if (!copies) throw new Error("The page has no lifecycle observer.");
  if (copies.length < calls.length) throw new Error(`The page kept ${copies.length} copies of its ${calls.length} open and renew answers.`);
  return calls.map((call, index) => {
    const copy = copies[index]!;
    expect([copy.path, copy.session, copy.input, copy.status], `the page's copy ${index} is of the same lifecycle request`)
      .toEqual([call.path, call.session, call.body === "{}" ? "{}" : "other", statuses[index]]);
    return { status: statuses[index] ?? null, body: copy.body };
  });
}
/** The fields of a reduced answer; a copy that could not be read or is not a JSON object fails with only that word. */
function answered(body: LifecycleBody, what: string): Exclude<LifecycleBody, string> {
  if (typeof body === "string") throw new Error(`The ${what} answer was ${body}.`);
  return body;
}

/**
 * The only lifecycle request `page` sent in `sent` is one fresh open: exactly `{}` with no presentation, answered once
 * with exactly a secret for the session it names and its first-use deadline. `mark` is the page's `lifecycleMark` when
 * `sent` started, or null for a page that had not loaded the dashboard yet.
 */
async function freshOpen(sent: Sent[], page: Page, mark: ObserverMark | null): Promise<{ binding: Binding; expiresAt: string }> {
  const calls = lifecycleOf(sent, page);
  expect(calls.map(call => [call.path, call.session, call.body]), "one fresh open").toEqual([[OPEN, null, "{}"]]);
  const [answer] = await lifecycleAnswers(calls, page, mark);
  expect(answer!.status, "the open was answered").toBe(200);
  const body = answered(answer!.body, "open");
  expect(body.exactKeys, "the open answers exactly expiresAt, secret and sessionId").toBe(true);
  expect(body.sessionId, "the opened session").toEqual(expect.stringMatching(SESSION_ID));
  expect(body.secret, "the secret names the opened session").toEqual({ sessionId: body.sessionId, digest: expect.stringMatching(DIGEST) });
  expect(body.expiresAt, "the first-use deadline").toEqual(expect.stringMatching(INSTANT));
  return { binding: body.secret as Binding, expiresAt: body.expiresAt! };
}

/**
 * Among the requests `page` sent in `sent`: there was a project list, every project read presents `binding`, no
 * provider route presents anything, and whatever else presents a session presents `binding`.
 */
function presentsOnly(sent: Sent[], page: Page, binding: Binding): void {
  const mine = sent.filter(entry => entry.page === page);
  const all = (entries: Sent[], expected: Presentation) => expect(entries.map(entry => [entry.path, entry.session])).toEqual(entries.map(entry => [entry.path, expected]));
  expect(mine.some(entry => entry.path === LIST), "the dashboard listed the projects").toBe(true);
  all(mine.filter(entry => BOUND_READS.has(entry.path)), binding);
  all(mine.filter(entry => entry.path.startsWith("/api/auth/")), null);
  all(mine.filter(entry => entry.session !== null), binding);
}

/** What the tab stores, read in the page: only shapes, comparisons and a digest leave it, never a stored value. */
interface TabStorage {
  local: number; session: string[]; scriptCookies: boolean;
  entry: null | "malformed" | { keys: string[]; v: boolean; scope: string | null; account: boolean; sessionId: string | null; digest: string | null; lock: boolean; credential: boolean };
}
function tabStorage(page: Page, accountId: string): Promise<TabStorage> {
  return page.evaluate(async ({ key, account, forbidden }) => {
    const session: string[] = [];
    for (let index = 0; index < sessionStorage.length; index++) {
      const name = sessionStorage.key(index);
      if (name !== null) session.push(name);
    }
    const raw = sessionStorage.getItem(key);
    let entry: TabStorage["entry"] = null;
    if (raw !== null) {
      let record: Record<string, unknown> | null = null;
      try {
        const value: unknown = JSON.parse(raw);
        if (typeof value === "object" && value !== null && !Array.isArray(value)) record = value as Record<string, unknown>;
      } catch { record = null; }
      if (!record) entry = "malformed";
      else {
        const { sessionId: storedId, secret, scope, lock } = record;
        const sessionId = typeof storedId === "string" && /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(storedId) ? storedId : null;
        const valid = sessionId !== null && typeof secret === "string" && secret.length === 105 && secret.startsWith(`wcs_${sessionId}_`) && /^[0-9a-f]{64}$/.test(secret.slice(41));
        const digest = !valid ? null : Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret as string))),
          byte => byte.toString(16).padStart(2, "0")).join("");
        entry = {
          keys: Object.keys(record).sort(), v: record.v === 1,
          scope: scope === "open" || scope === "token" || scope === "account" ? scope : null,
          account: record.accountId === account, sessionId, digest, lock: typeof lock === "string" && /^[0-9a-f]{32}$/.test(lock),
          credential: forbidden.some(value => raw.includes(value)) || /bearer|authorization|cookie|password|session_token/i.test(raw),
        };
      }
    }
    return { local: localStorage.length, session, scriptCookies: document.cookie !== "", entry };
  }, { key: COORDINATION_STORAGE_KEY, account: accountId, forbidden: fixturePasswords });
}
/** The tab stores its coordination entry for `binding` of this account and nothing else: no cookie, password or bearer. */
const storesOnly = (binding: Binding): TabStorage => ({
  local: 0, session: [COORDINATION_STORAGE_KEY], scriptCookies: false,
  entry: { keys: ["accountId", "lock", "scope", "secret", "sessionId", "v"], v: true, scope: "account", account: true,
    sessionId: binding.sessionId, digest: binding.digest, lock: true, credential: false },
});
const STORES_NOTHING: TabStorage = { local: 0, session: [], scriptCookies: false, entry: null };

/**
 * Before the dashboard's own scripts, every document of the context notes whether it started with a coordination
 * entry (a reload keeps the tab's storage, a tab opened by `window.open` gets a copy) and the public session ID it
 * names. Nothing is changed.
 */
async function noteInheritedEntry(context: BrowserContext): Promise<void> {
  await context.addInitScript(key => {
    let raw: string | null = null;
    try { raw = sessionStorage.getItem(key); } catch { raw = null; }
    let sessionId: string | null = null;
    try {
      const value = JSON.parse(raw ?? "null") as { sessionId?: unknown } | null;
      if (value && typeof value.sessionId === "string" && /^[0-9a-f-]{36}$/.test(value.sessionId)) sessionId = value.sessionId;
    } catch { sessionId = null; }
    (window as unknown as { __coordinationInherited?: unknown }).__coordinationInherited = { present: raw !== null, sessionId };
  }, COORDINATION_STORAGE_KEY);
}
const inheritedEntry = (page: Page) =>
  page.evaluate(() => (window as unknown as { __coordinationInherited?: { present: boolean; sessionId: string | null } }).__coordinationInherited ?? null);

/** Copies the tab's stored secret into page memory for `presentHeld`; only whether there was one comes back. */
const holdStoredSecret = (page: Page) => page.evaluate(key => {
  let secret: unknown = null;
  try { secret = (JSON.parse(sessionStorage.getItem(key) ?? "null") as { secret?: unknown } | null)?.secret ?? null; } catch { secret = null; }
  (window as unknown as { __heldCoordination?: unknown }).__heldCoordination = typeof secret === "string" ? secret : null;
  return typeof secret === "string";
}, COORDINATION_STORAGE_KEY);
const dropHeldSecret = (page: Page) => page.evaluate(() => { delete (window as unknown as { __heldCoordination?: unknown }).__heldCoordination; });
interface HeldAnswer { status: number; category: unknown; reason: unknown }
/**
 * One same-origin read from the page beside the browser's cookie, presenting the held secret (with `tamper`, the same
 * secret with its last digit changed). Only the status and a refusal's category and reason come back.
 */
const presentHeld = (page: Page, id: ReadId, input: object, tamper = false) => page.evaluate(async ({ target, payload, change }): Promise<HeldAnswer | null> => {
  const held = (window as unknown as { __heldCoordination?: unknown }).__heldCoordination;
  if (typeof held !== "string") return null;
  const secret = change ? held.slice(0, -1) + (held.endsWith("0") ? "1" : "0") : held;
  const response = await fetch(target, {
    method: "POST", mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json", Accept: "application/json", "Coordination-Session": secret }, body: JSON.stringify(payload),
  });
  let body: unknown = null;
  try { body = await response.json(); } catch { body = null; }
  const error = (body as { error?: { category?: unknown; reason?: unknown } } | null)?.error;
  return { status: response.status, category: error?.category ?? null, reason: error?.reason ?? null };
}, { target: `${OPERATIONS}${id}`, payload: input, change: tamper });

/** Where each document keeps its copies of the dashboard's project read answers (`observeGuiReads`). */
const GUI_READ_OBSERVER = "__guiReadObserver";
interface ObservedEntry { seq: number; path: string; presented: boolean; input: string | null; status: number | null; text: string | null; failed: boolean; done: Promise<void> }
/**
 * One operation a document sent, as its observer reduced it at once: the operation's name from the path (`other` for
 * anything that is not a plain operation name), whether it presented a coordination binding (never the value), the
 * status, and for a refusal only `category:reason` when both are lowercase words (`unreadable` otherwise). No body,
 * header, ID or URL is kept.
 */
interface TracedOperation { seq: number; operation: string; presented: boolean; status: number | null; code: string | null; failed: boolean }
interface GuiReadObserver { document: string; seq: number; entries: ObservedEntry[]; trace: TracedOperation[] }
interface ObserverMark { document: string; seq: number }
/**
 * Before the dashboard's own scripts, every document of `target` copies the answer of each identity read, project read
 * and Knowledge operation it sends (`DESCRIBE`, `BOUND_READS` and `KNOWLEDGE_OPERATIONS`, POST only) with
 * `Response.clone()`. The page still gets the very promise and response `fetch` returned, and no request is added or
 * changed. The dashboard reads every answer as a stream, and Playwright asks Chromium for a body
 * (`Network.getResponseBody`) only after the request settles, when Chromium may no longer hold it ("No data found for
 * resource with given identifier"); the copy does not depend on that. Each copy keeps the request body (never a header,
 * so no credential), whether a binding was presented, the status and the answer text. Every operation the document
 * sends, lifecycle requests included, is also traced as a `TracedOperation` for failure messages; a lifecycle answer
 * is read only when it is a refusal, so no secret is ever copied. A document keeps its newest 64 of each.
 */
async function observeGuiReads(target: Page | BrowserContext): Promise<void> {
  await target.addInitScript(({ key, operations, paths, knowledge, header, keep }) => {
    const original = window.fetch;
    const observer: GuiReadObserver = { document: `${performance.timeOrigin}:${Math.random()}`, seq: 0, entries: [], trace: [] };
    (window as unknown as Record<string, unknown>)[key] = observer;
    const name = /^[a-z]+(?:[._][a-z]+)*$/, word = /^[a-z]{1,32}(?:_[a-z]{1,32}){0,7}$/;
    /** `category:reason` of a released refusal when both are plain words; nothing else of the body leaves this function. */
    const refusalCode = (text: string): string => {
      try {
        const error = (JSON.parse(text) as { error?: { category?: unknown; reason?: unknown } } | null)?.error;
        const { category, reason } = error ?? {};
        return typeof category === "string" && word.test(category) && typeof reason === "string" && word.test(reason) ? `${category}:${reason}` : "unreadable";
      } catch { return "unreadable"; }
    };
    window.fetch = function (this: unknown, ...args: [RequestInfo | URL, RequestInit?]): Promise<Response> {
      const answer = Reflect.apply(original, this, args) as Promise<Response>;
      try {
        const [input, init] = args;
        // The page's own Request; this file's `Request` is Playwright's type.
        const request = input instanceof globalThis.Request ? input : null;
        const url = new URL(request ? request.url : String(input), location.href);
        if ((init?.method ?? request?.method ?? "GET").toUpperCase() === "POST" && url.origin === location.origin && url.pathname.startsWith(operations)) {
          const seq = ++observer.seq;
          let presented = false;
          try { presented = new Headers(init?.headers ?? request?.headers).has(header); } catch { presented = false; }
          const operation = url.pathname.slice(operations.length);
          const traced: TracedOperation = { seq, operation: name.test(operation) ? operation : "other", presented, status: null, code: null, failed: false };
          // Registered before the page's own continuation, so a clone is taken before the page reads the body.
          void answer.then(response => {
            traced.status = response.status;
            if (response.status === 200) return;
            return response.clone().text().then(text => { traced.code = refusalCode(text); });
          }).catch(() => { traced.failed = true; });
          observer.trace.push(traced);
          if (observer.trace.length > keep) observer.trace.shift();
          if (paths.includes(url.pathname) || url.pathname.startsWith(knowledge)) {
            const entry: ObservedEntry = { seq, path: url.pathname, presented, input: typeof init?.body === "string" ? init.body : null,
              status: null, text: null, failed: false, done: Promise.resolve() };
            entry.done = answer.then(response => { entry.status = response.status; return response.clone().text(); })
              .then(text => { entry.text = text; }, () => { entry.failed = true; });
            observer.entries.push(entry);
            if (observer.entries.length > keep) observer.entries.shift();
          }
        }
      } catch { /* The observer never changes what the page sees. */ }
      return answer;
    };
  }, { key: GUI_READ_OBSERVER, operations: OPERATIONS, paths: [DESCRIBE, ...BOUND_READS], knowledge: KNOWLEDGE_OPERATIONS, header: COORDINATION_HEADER, keep: 64 });
}
/** The current document and how many operations it has sent, or null before the observer runs. */
const observerMark = (page: Page): Promise<ObserverMark | null> => page.evaluate(key => {
  const observer = (window as unknown as Record<string, GuiReadObserver | undefined>)[key];
  return observer ? { document: observer.document, seq: observer.seq } : null;
}, GUI_READ_OBSERVER);
/**
 * The page's copy of the first `path` read its current document sent after `mark` (in a document that started after
 * the mark, its first), once that copy is complete. With `presented` set, only a read that did (true) or did not
 * (false) present a binding is taken.
 */
const observedRead = (page: Page, path: string, mark: ObserverMark | null, presented: boolean | null = null) => page.evaluate(async ({ key, target, after, bound }) => {
  const observer = (window as unknown as Record<string, GuiReadObserver | undefined>)[key];
  if (!observer) return null;
  const since = after !== null && after.document === observer.document ? after.seq : 0;
  const entry = observer.entries.find(candidate => candidate.path === target && candidate.seq > since && (bound === null || candidate.presented === bound));
  if (!entry) return null;
  await entry.done;
  return { input: entry.input, status: entry.status, text: entry.text, failed: entry.failed };
}, { key: GUI_READ_OBSERVER, target: path, after: mark, bound: presented });
/** Every identity read, project read and Knowledge operation the page's current document has sent so far is complete. */
const guiReadsSettled = (page: Page) => page.evaluate(async key => {
  const observer = (window as unknown as Record<string, GuiReadObserver | undefined>)[key];
  await Promise.all((observer?.entries ?? []).map(entry => entry.done));
}, GUI_READ_OBSERVER);
/**
 * The operations the page sent since `mark`, as traced so far (`TracedOperation`), one line each: name, bound or unbound,
 * the status (`pending` before an answer, `failed` without one) and a refusal's code. A reload since the mark is named,
 * and only the new document's operations are listed. Nothing else of a request or answer is in it.
 */
async function tracedSince(page: Page, mark: ObserverMark | null): Promise<string> {
  let seen: { reloaded: boolean; trace: Omit<TracedOperation, "seq">[] } | null;
  try {
    seen = await page.evaluate(({ key, after }) => {
      const observer = (window as unknown as Record<string, GuiReadObserver | undefined>)[key];
      if (!observer) return null;
      const since = after !== null && after.document === observer.document ? after.seq : null;
      return { reloaded: since === null, trace: observer.trace.filter(entry => entry.seq > (since ?? 0)).map(({ operation, presented, status, code, failed }) => ({ operation, presented, status, code, failed })) };
    }, { key: GUI_READ_OBSERVER, after: mark });
  } catch { return "unknown (the page could not be read)"; }
  if (!seen) return "unknown (the page has no read observer)";
  const lines = seen.trace.map(({ operation, presented, status, code, failed }) =>
    `${operation} ${presented ? "bound" : "unbound"} ${failed ? "failed" : status ?? "pending"}${code ? ` ${code}` : ""}`);
  return `${seen.reloaded ? "(in a new document) " : ""}${lines.length ? lines.join("; ") : "none"}`;
}

/**
 * One awaited request of the dashboard, registered before the action so it cannot be missed: the first POST to the
 * operation after registration (with `bound` set, only one that does or does not present a binding). `settled` never
 * rejects; it holds the request or the wait's failure (its 20 s timeout or the page closing).
 */
interface AwaitedRequest { id: ReadId; bound: boolean | null; settled: Promise<{ request: Request } | { error: unknown }> }
function awaitRequest(page: Page, id: ReadId, bound: boolean | null = null): AwaitedRequest {
  const path = `${OPERATIONS}${id}`;
  const settled = page.waitForRequest(request => request.method() === "POST" && new URL(request.url()).pathname === path
    && (bound === null || (COORDINATION_HEADER in request.headers()) === bound), { timeout: 20_000 })
    .then(request => ({ request }), (error: unknown) => ({ error }));
  return { id, bound, settled };
}
const describeAwaited = ({ id, bound }: AwaitedRequest) => bound === null ? id : `${bound ? "bound" : "unbound"} ${id}`;
/** The action under observation: whether it has settled is part of every failure message. */
interface ObservedAction { state(): string; done: Promise<void>; failed: Promise<never> }
function observeAction(action: () => Promise<unknown>): ObservedAction {
  let state = "had not settled";
  const done = Promise.resolve().then(action).then(() => { state = "had resolved"; },
    (error: unknown) => { state = `had rejected (${error instanceof Error ? error.name : "non-error"})`; throw error; });
  // Rejects with the action's own error as soon as it fails, and never settles otherwise.
  const failed = done.then(() => new Promise<never>(() => undefined));
  return { state: () => state, done, failed };
}
/**
 * The requests of `waits`, or a failure naming `stage`, each request that did not come, whether the action had settled
 * and every operation the page sent since `mark`. An action that fails first fails with its own error.
 */
async function requestsOf(page: Page, mark: ObserverMark | null, stage: string, waits: readonly AwaitedRequest[], action: ObservedAction, context = ""): Promise<Request[]> {
  const settled = await Promise.race([Promise.all(waits.map(wait => wait.settled)), action.failed]);
  const missing = waits.filter((_, index) => !("request" in settled[index]!));
  if (missing.length) {
    throw new Error(`${stage}: the dashboard sent no ${missing.map(describeAwaited).join(" and no ")} within 20 s of the action, which ${action.state()}.`
      + `${context ? ` ${context}` : ""} Operations the page sent since the action: ${await tracedSince(page, mark)}.`);
  }
  return settled.map(entry => (entry as { request: Request }).request);
}

interface GuiRead { status: number; body: unknown; origin: string | null; referer: string | null; session: Presentation }
/**
 * The dashboard's `request` for `id` with its answer, the request's own Origin and Referer as the browser sent them and
 * its coordination presentation, reduced to a binding at once. No other header is read, so no credential is captured.
 * The answer is the page's own copy of that request's answer (`observeGuiReads`, which `page` must carry), and its
 * input and status must be the request's.
 */
async function readOf(page: Page, id: ReadId, request: Request, mark: ObserverMark | null, presented: boolean | null = null): Promise<GuiRead> {
  const response = await request.response();
  if (!response) throw new Error(`The dashboard's ${id} request had no response.`);
  await response.finished();
  const failure = request.failure();
  if (failure) throw new Error(`The dashboard's ${id} request failed after its answer began: ${failure.errorText}`);
  const observed = await observedRead(page, new URL(request.url()).pathname, mark, presented);
  if (!observed || observed.failed || observed.text === null) throw new Error(`The page kept no complete copy of the dashboard's ${id} answer.`);
  expect([observed.input, observed.status], `the page's copy is of the dashboard's ${id} request`).toEqual([request.postData(), response.status()]);
  let body: unknown;
  // A body is never quoted, also when it is not JSON.
  try { body = JSON.parse(observed.text) as unknown; } catch { throw new Error(`The dashboard's ${id} answer (status ${response.status()}) is not JSON.`); }
  return { status: response.status(), body, origin: await request.headerValue("origin"), referer: await request.headerValue("referer"),
    session: presentationOf(await request.headerValue(COORDINATION_HEADER)) };
}
/** The first request the dashboard itself sends for each operation after the action starts, with its answer (`readOf`). */
async function guiReads(page: Page, ids: readonly ReadId[], action: () => Promise<unknown>): Promise<GuiRead[]> {
  const mark = await observerMark(page);
  const waits = ids.map(id => awaitRequest(page, id));
  const acted = observeAction(action);
  const requests = await requestsOf(page, mark, `${ids.join(", ")} after the action`, waits, acted);
  await acted.done;
  return Promise.all(requests.map((request, index) => readOf(page, ids[index]!, request, mark)));
}
const guiRead = async (page: Page, id: ReadId, action: () => Promise<unknown>) => (await guiReads(page, [id], action))[0]!;
/**
 * The Knowledge view's own refresh after `action`, in its two stages (`useKnowledge`). Discovery sends the unbound
 * `session.describe` and the bound `project.list` together; only when both succeed and the list names a project while
 * none is selected does the selection send the bound `knowledge.tasks` and `project.status`. Every request of both
 * stages is awaited from before the action. A first stage that is missing or not answered 200 fails as such, naming
 * what the page sent; otherwise `checkDiscovery` runs on its answers before the second stage is awaited, so a failure
 * names the stage it belongs to.
 */
async function knowledgeRefreshReads(page: Page, action: () => Promise<unknown>, checkDiscovery: (described: GuiRead, listed: GuiRead) => void):
  Promise<{ described: GuiRead; listed: GuiRead; tasks: GuiRead; header: GuiRead }> {
  const mark = await observerMark(page);
  if (!mark) throw new Error("The page has no read observer.");
  const discovery = [awaitRequest(page, "session.describe", false), awaitRequest(page, "project.list", true)];
  const selection = [awaitRequest(page, "knowledge.tasks", true), awaitRequest(page, "project.status", true)];
  const acted = observeAction(action);
  const [describeRequest, listRequest] = await requestsOf(page, mark, "Knowledge discovery", discovery, acted);
  await acted.done;
  const traced = (stage: string) => async (error: unknown): Promise<never> => {
    // A plain failure of `readOf` (no answer, no copy, not JSON) gains the trace; an assertion keeps its own message.
    if (error instanceof Error && error.name === "Error") throw new Error(`${stage}: ${error.message} Operations the page sent since the action: ${await tracedSince(page, mark)}.`);
    throw error;
  };
  const [described, listed] = await Promise.all([readOf(page, "session.describe", describeRequest!, mark, false), readOf(page, "project.list", listRequest!, mark, true)])
    .catch(traced("Knowledge discovery"));
  if (described.status !== 200 || listed.status !== 200) {
    throw new Error(`Knowledge discovery: session.describe answered ${described.status} and project.list ${listed.status}, so the view selects no project`
      + ` and sends no knowledge.tasks or project.status. Operations the page sent since the action: ${await tracedSince(page, mark)}.`);
  }
  checkDiscovery(described, listed);
  const [tasksRequest, statusRequest] = await requestsOf(page, mark, "Knowledge selection", selection, acted,
    "Discovery had answered 200 twice, describing the reader and listing the project.");
  const [tasks, header] = await Promise.all([readOf(page, "knowledge.tasks", tasksRequest!, mark, true), readOf(page, "project.status", statusRequest!, mark, true)])
    .catch(traced("Knowledge selection"));
  return { described, listed, tasks, header };
}
/** Paths of every request the page sends to the deferred runtime routes or the retired identity read. */
function recordRuntimeRequests(page: Page): string[] {
  const seen: string[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith("/api/runtime/") || path === "/api/identity") seen.push(path);
  });
  return seen;
}
/**
 * Paths of every request the page sends to a Knowledge operation (`content`) and to the legacy Knowledge route or
 * either MCP listener (`legacy`). The account session reaches Knowledge only through the operations surface (D3-2b).
 */
function recordKnowledgeRequests(page: Page): { content: string[]; legacy: string[] } {
  const seen = { content: [] as string[], legacy: [] as string[] };
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (path.startsWith(KNOWLEDGE_OPERATIONS)) seen.content.push(path);
    else if (path === "/api/knowledge" || path.startsWith("/api/knowledge/") || path === "/mcp" || path.startsWith("/mcp/")) seen.legacy.push(path);
  });
  return seen;
}

/**
 * One claim or runtime operation the page sent (`claim.*`, `runtime.*` on the operations surface): its operation name,
 * its coordination presentation reduced to a binding at once, whether it carried an idempotency key (never the key),
 * its request body (the operation input; no credential travels in it) and the status it was answered with. No other
 * header and no answer body is read.
 */
interface ClaimSent { operation: string; session: Presentation; keyed: boolean; input: string | null; status: Promise<number | null> }
function recordClaimOperations(page: Page): ClaimSent[] {
  const sent: ClaimSent[] = [];
  page.on("request", request => {
    const path = new URL(request.url()).pathname;
    if (!path.startsWith(`${OPERATIONS}claim.`) && !path.startsWith(`${OPERATIONS}runtime.`)) return;
    const headers = request.headers();
    sent.push({ operation: path.slice(OPERATIONS.length), session: presentationOf(headers[COORDINATION_HEADER]), keyed: "idempotency-key" in headers,
      input: request.postData(), status: request.response().then(response => response ? response.status() : null).catch(() => null) });
  });
  return sent;
}
/**
 * Best-effort cleanup only: releases the registration's claim that this tab's own binding holds, as the holder must,
 * through the bound `project.status` that names its claim ID and one keyed `claim.release`. Only a short outcome comes
 * back, never the secret, the claim ID or an answer body.
 */
const releaseOwnClaim = (page: Page, projectId: string, registration: string) => page.evaluate(async ({ key, project, target, idempotencyKey }) => {
  let secret: unknown = null;
  try { secret = (JSON.parse(sessionStorage.getItem(key) ?? "null") as { secret?: unknown } | null)?.secret ?? null; } catch { secret = null; }
  if (typeof secret !== "string") return "no stored binding";
  const held = secret;
  const send = (id: string, body: object, extra: Record<string, string> = {}) => fetch(`/api/operations/${id}`, {
    method: "POST", mode: "same-origin", credentials: "same-origin", cache: "no-store", redirect: "error",
    headers: { "Content-Type": "application/json", Accept: "application/json", "Coordination-Session": held, ...extra }, body: JSON.stringify(body),
  });
  const status = await send("project.status", { projectId: project, compact: false });
  if (status.status !== 200) return `project.status answered ${status.status}`;
  const detail = await status.json() as { registrations?: Array<{ registrationId?: unknown; ownClaim?: { claimId?: unknown } }> };
  const claimId = detail.registrations?.find(entry => entry.registrationId === target)?.ownClaim?.claimId;
  if (typeof claimId !== "string") return "no own claim";
  const released = await send("claim.release", { registrationId: target, claimId }, { "Idempotency-Key": idempotencyKey });
  return released.status === 200 ? "released" : `claim.release answered ${released.status}`;
}, { key: COORDINATION_STORAGE_KEY, project: projectId, target: registration, idempotencyKey: randomUUID() });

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
  /** The registration's parent project, created with it by the fixture's `project.create`; project roles are granted on it. */
  let runtimeProjectId = "";
  /** The registration's mapping version as `project.create` answered it; nothing moves or detaches it here. */
  let registrationMappingVersion = 0;
  let maintainerId = "";
  let readerId = "";
  let operatorId = "";
  let knowledgeProjectId = "";
  /** The operator's seeded task in the Knowledge project. */
  let knowledgeTaskId = "";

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
    // The fixture's one `project.create` answered a registration and its own parent project, never the same ID.
    const created = fixture.projects[0]!;
    expect(created).toMatchObject({ id: expect.any(String), projectId: expect.any(String), mappingVersion: expect.any(Number), name: registrationName });
    expect(created.projectId).not.toBe(created.id);
    registrationId = created.id;
    runtimeProjectId = created.projectId;
    registrationMappingVersion = created.mappingVersion;
    const cli = (args: string[], input?: unknown) => fixture.cliResult(args, input).then(result => {
      expect(result.code, result.stderr).toBe(0);
      return result.stdout.trim() ? JSON.parse(result.stdout) as Record<string, unknown> : {};
    });

    await cli(["auth", "provider", "configure", "--input-stdin"], { module: providerModule, origin: publicOrigin, signingSecret: { kind: "generate" } });
    // The removed `identity` command is refused with its removal on stderr and creates nothing; the full listing below
    // shows exactly the two projects. The Knowledge-only project is the operator's `projects create` without a repository
    // (project.create, D3-3b), which answers exactly one active project at revision 1 and no registration.
    const removed = await fixture.cliResult(["identity", "create-knowledge-project", "--name", knowledgeProjectName]);
    expect([removed.code, removed.signal, removed.stdout, removed.stderr.trim()]).toEqual([1, null, "", IDENTITY_REMOVED]);
    const knowledgeCreated = await cli(["projects", "create", "--name", knowledgeProjectName]) as { project: { projectId: string } };
    knowledgeProjectId = knowledgeCreated.project.projectId;
    expect(knowledgeCreated).toEqual({ project: { projectId: expect.any(String), name: knowledgeProjectName, status: "active", revision: 1 }, registration: null });
    expect([knowledgeProjectId, registrationId]).not.toContain(runtimeProjectId);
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
    // runtime routes under test still read the legacy runtime memberships (D3-4, D3-7). The Knowledge membership is kept
    // to show that after the D3-2b cutover it no longer reaches Knowledge, which only a project role does. The stopped,
    // locked fixture installation receives them through the store's own writers, never a raw insert and never a project
    // role. The registration already has its parent from `project.create`, and project roles are granted later only by
    // role grant.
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
    });
    // Each compare-and-set from revision 0 also proves the refused retired writers left no membership behind.
    expect(seeded.runtime.map(({ principalId, role, revision, revokedAt }) => ({ principalId, role, revision, revokedAt }))).toEqual([
      { principalId: maintainerId, role: "operator", revision: 1, revokedAt: null },
      { principalId: operatorId, role: "operator", revision: 1, revokedAt: null },
      { principalId: readerId, role: "reader", revision: 1, revokedAt: null },
    ]);
    expect(seeded.knowledge).toMatchObject([{ principalId: operatorId, role: "operator", revision: 1, revokedAt: null }]);
    // The browser proofs start from a fresh boot of the provisioned installation.
    await fixture.restart(["--public-url", publicOrigin]);
    // A legacy membership or a project created by the local operator implies no project or installation role.
    for (const id of [maintainerId, readerId, operatorId]) {
      expect((await cli(["account", "get", id])).account).toMatchObject({ roles: { installation: [], projects: [] }, adminRevision: "0" });
    }
    for (const id of [runtimeProjectId, knowledgeProjectId]) {
      expect(await cli(["role", "list", id])).toEqual({ projectId: id, revision: "0", items: [], nextCursor: null });
    }
    // The full-authority local read shows the mapping `project.create` wrote: the registration is the runtime project's
    // only one, not a parentless item, and the Knowledge project has none.
    const projects = await cli(["projects", "list"]) as { items: Array<{ projectId: string | null; name: string; registrations: Array<{ registrationId: string; name: string }> }>; nextCursor: string | null };
    expect(projects.nextCursor).toBeNull();
    expect(projects.items.filter(item => item.projectId === null)).toEqual([]);
    expect(projects.items.map(item => item.projectId).sort()).toEqual([knowledgeProjectId, runtimeProjectId].sort());
    expect(projects.items.find(item => item.projectId === runtimeProjectId)).toMatchObject({ name: runtimeProjectName,
      registrations: [{ registrationId, name: registrationName, mappingVersion: registrationMappingVersion }] });
    expect(projects.items.find(item => item.projectId === knowledgeProjectId)).toMatchObject({ name: knowledgeProjectName, registrations: [] });
    // Real Knowledge content, written by the live local operator through the content CLI on its private socket before
    // any browser session exists, so no dashboard request competes with it. It grants no role either.
    const written = await cli(["knowledge", "create_task", "--json",
      JSON.stringify({ projectId: knowledgeProjectId, title: knowledgeTaskTitle, description: knowledgeTaskDescription }), "--idempotency-key", "account-browser-seed"]);
    expect(Reflect.ownKeys(written), "a write releases { value }").toEqual(["value"]);
    const task = written.value as { id: string };
    expect(task).toMatchObject({ id: expect.any(String), projectId: knowledgeProjectId, title: knowledgeTaskTitle, description: knowledgeTaskDescription });
    knowledgeTaskId = task.id;
    expect(await cli(["role", "list", knowledgeProjectId])).toEqual({ projectId: knowledgeProjectId, revision: "0", items: [], nextCursor: null });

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
  /** The full-authority local read of the registration's claim relation: `other` for any held claim, else `none`. */
  const claimState = async () => {
    const result = await fixture.cliResult(["projects", "list"]);
    expect(result.code, result.stderr).toBe(0);
    const listed = JSON.parse(result.stdout) as { items: Array<{ projectId: string | null; registrations: Array<{ registrationId: string; claim: string }> }> };
    return listed.items.find(item => item.projectId === runtimeProjectId)?.registrations.find(entry => entry.registrationId === registrationId)?.claim;
  };

  it("runs the password session lifecycle with real cookies and binds each tab's project reads", async () => {
    // The test owns one context, so the second tab and the `window.open` copy share the first tab's cookies. The context
    // `browser.newPage()` makes belongs to its single page and refuses `context.newPage()`.
    const context = await browser!.newContext();
    try {
      const page = await context.newPage();
      const sent = recordRequests(context);
      await noteInheritedEntry(context);
      await observeGuiReads(context);
      await observeLifecycle(context);
      const seen = recordRuntimeRequests(page);
      // Only this test's own same-origin requests below reach the deferred runtime routes; the dashboard sends none.
      let direct = 0;
      const runtime = async (route: "mutate" | "tests", input: object) => { direct += 1; return pagePost(page, `/api/runtime/${route}`, input); };
      const main = fixture.projects[0]!.main;
      const noProjects = { items: [], nextCursor: null };
      await page.goto(publicOrigin);
      await pwExpect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();

      await signIn(page, maintainerEmail, "wrong-password");
      await pwExpect(page.getByText("Sign-in failed. Check the credentials and try again.")).toBeVisible();
      // Anonymous, the tab neither opens nor stores a binding.
      expect(lifecycleOf(sent, page).map(entry => entry.path)).toEqual([]);
      expect(await tabStorage(page, maintainerId)).toEqual(STORES_NOTHING);

      let mark = sent.length;
      let since = await lifecycleMark(page);
      const listed = await guiRead(page, "project.list", () => signIn(page, maintainerEmail, maintainerPassword));
      fromPage(listed);
      expect(listed.body).toEqual(noProjects);
      await onProjects(page);
      await pwExpect(page.getByRole("heading", { name: runtimeProjectName, exact: true })).toHaveCount(0);
      // Once the cookie proved the account, the first list opened the tab's binding with exactly `{}`, a bound describe
      // confirmed its account, and every project read presented it; the provider routes never saw it.
      const signedIn = sent.slice(mark);
      const opened = await freshOpen(signedIn, page, since);
      const first = opened.binding;
      expect(listed.session).toEqual(first);
      presentsOnly(signedIn, page, first);
      const order = signedIn.filter(entry => entry.page === page);
      const openAt = order.findIndex(entry => entry.path === OPEN);
      const confirmedAt = order.findIndex(entry => entry.path === DESCRIBE && entry.session !== null);
      expect(openAt).toBeGreaterThanOrEqual(0);
      expect(confirmedAt, "a bound describe follows the open").toBeGreaterThan(openAt);
      expect(order.findIndex(entry => entry.path === LIST), "and precedes the first list").toBeGreaterThan(confirmedAt);
      // The tab's only storage is its coordination entry for that binding and this account: no cookie, password or bearer,
      // and nothing in localStorage. The provider cookies stay HttpOnly, and nothing goes into the URL.
      await pwExpect.poll(() => tabStorage(page, maintainerId)).toEqual(storesOnly(first));
      const cookies = (await context.cookies(publicOrigin)).map(({ name, httpOnly, secure, sameSite }) => ({ name, httpOnly, secure, sameSite }));
      expect(cookies.length).toBeGreaterThan(0);
      expect(cookies).toEqual(cookies.map(() => ({ name: expect.stringMatching(/^__Secure-wtc\./), httpOnly: true, secure: true, sameSite: "Strict" })));
      expect(page.url()).not.toMatch(/token|password|wcs_/i);

      // The controller checks the presentation: the stored secret admits a read beside the same cookie, the same secret
      // with one digit changed is refused as a coordination refusal, and that refusal leaves the binding live.
      expect(await holdStoredSecret(page)).toBe(true);
      expect(await presentHeld(page, "project.list", { limit: 100 })).toEqual({ status: 200, category: null, reason: null });
      const tampered = await presentHeld(page, "project.list", { limit: 100 }, true);
      expect(tampered).toMatchObject({ status: 401, category: "unauthenticated" });
      expect(STALE_REASONS).toContain(tampered!.reason);
      expect(await presentHeld(page, "project.list", { limit: 100 })).toEqual({ status: 200, category: null, reason: null });
      await dropHeldSecret(page);
      // Unbound reads, which the operations still allow, keep their answers.
      await seesNoProject(page, maintainerId);
      expect(seen).toEqual([]);

      // A reload continues the same binding: the new document inherited the entry, renewed it with exactly `{}` and no new
      // open, and its reads present it. The renewal after the first bound use extends the first-use deadline.
      mark = sent.length;
      since = await lifecycleMark(page);
      const reloaded = await guiRead(page, "project.list", () => page.reload());
      fromPage(reloaded);
      expect(reloaded.body).toEqual(noProjects);
      expect(reloaded.session).toEqual(first);
      await onProjects(page);
      expect(await inheritedEntry(page)).toEqual({ present: true, sessionId: first.sessionId });
      const renewals = lifecycleOf(sent.slice(mark), page);
      expect(renewals.length, "the reload renewed").toBeGreaterThanOrEqual(1);
      expect(renewals.map(call => [call.path, call.session, call.body]), "only renewals of the inherited binding")
        .toEqual(renewals.map(() => [RENEW, first, "{}"]));
      // The reloaded document sent every one of them: the copies since the mark are its own.
      for (const answer of await lifecycleAnswers(renewals, page, since)) {
        expect(answer.status, "the renewal was answered").toBe(200);
        const body = answered(answer.body, "renewal");
        expect(body).toEqual({ exactKeys: true, sessionId: first.sessionId, expiresAt: expect.stringMatching(INSTANT), secret: null });
        expect(Date.parse(body.expiresAt!)).toBeGreaterThan(Date.parse(opened.expiresAt));
      }
      presentsOnly(sent.slice(mark), page, first);
      await pwExpect.poll(() => tabStorage(page, maintainerId)).toEqual(storesOnly(first));

      // A second tab under the same cookie is signed in without a sign-in and opens a binding of its own.
      const second = await context.newPage();
      const secondRuntime = recordRuntimeRequests(second);
      let others: Binding[] = [];
      try {
        mark = sent.length;
        const secondList = await guiRead(second, "project.list", () => second.goto(publicOrigin));
        fromPage(secondList);
        expect(secondList.body).toEqual(noProjects);
        await onProjects(second);
        expect(await inheritedEntry(second)).toEqual({ present: false, sessionId: null });
        // The tab loaded nothing before the dashboard, so every copy its document kept is of this slice.
        const own = (await freshOpen(sent.slice(mark), second, null)).binding;
        expect(own.sessionId).not.toBe(first.sessionId);
        expect(own.digest).not.toBe(first.digest);
        expect(secondList.session).toEqual(own);
        presentsOnly(sent.slice(mark), second, own);
        await pwExpect.poll(() => tabStorage(second, maintainerId)).toEqual(storesOnly(own));
        expect(await operation(second, "session.describe")).toMatchObject({ status: 200, body: { actor: { kind: "human", accountId: maintainerId } } });
        expect(secondRuntime).toEqual([]);
        others = [own];
      } finally {
        await second.close();
      }

      // A tab opened from this one starts with a copy of its storage. The copy never presents the inherited secret, not
      // even to close it, opens its own binding and keeps only that one; the original tab's binding stays live.
      mark = sent.length;
      const [copy] = await Promise.all([context.waitForEvent("page"), page.evaluate(() => { window.open(window.location.href, "_blank"); })]);
      const copyRuntime = recordRuntimeRequests(copy);
      try {
        await onProjects(copy);
        await pwExpect.poll(() => sent.slice(mark).some(entry => entry.page === copy && entry.path === LIST), "the copy listed the projects").toBe(true);
        expect(await inheritedEntry(copy)).toEqual({ present: true, sessionId: first.sessionId });
        const own = (await freshOpen(sent.slice(mark), copy, null)).binding;
        expect([first, ...others].map(binding => binding.sessionId)).not.toContain(own.sessionId);
        expect([first, ...others].map(binding => binding.digest)).not.toContain(own.digest);
        presentsOnly(sent.slice(mark), copy, own);
        await pwExpect.poll(() => tabStorage(copy, maintainerId)).toEqual(storesOnly(own));
        expect(copyRuntime).toEqual([]);
        expect(await tabStorage(page, maintainerId)).toEqual(storesOnly(first));
        mark = sent.length;
        const again = await guiRead(page, "project.list", () => page.getByRole("button", { name: "Refresh", exact: true }).click());
        fromPage(again);
        expect(again.body).toEqual(noProjects);
        expect(again.session).toEqual(first);
        expect(lifecycleOf(sent.slice(mark), page).map(entry => entry.path)).toEqual([]);
      } finally {
        await copy.close();
      }

      // Discovery needs a project role. The legacy operator can still enqueue the fixture's known passing
      // preset on the deferred tests route until D3-7.
      expect((await runtime("tests", { operation: "presets", projectId: registrationId })).status).toBe(400);
      expect(await operation(page, "test_preset.list", { registrationId })).toMatchObject({ status: 404, body: NOT_FOUND });
      const presetId = "node:test";

      expect(await claimState(), "no claim before this proof").toBe("none");
      // The retired cookie route: the fixed cookie refusal of a path the browser boundary no longer owns, before any
      // authority, membership or effect.
      expect(await runtime("mutate", { operation: "claim", projectId: registrationId, idempotencyKey: randomUUID(), worktreePath: main, reason: "GUI HTTPS proof", ttlSeconds: 1800, start: false }))
        .toEqual({ status: 401, body: { code: "invalid_credential" } });
      // Nor does the membership confer a claim on the operations surface, where only a project role does.
      const refusedClaim = await pagePost(page, "/api/operations/claim.acquire", { registrationId, worktreePath: main, reason: "GUI HTTPS proof" });
      expect(refusedClaim.status, JSON.stringify(refusedClaim.body)).not.toBe(200);
      expect(Object.keys(refusedClaim.body as object)).toEqual(["error"]);
      expect(await claimState(), "no claim was taken").toBe("none");
      // A run this proof queued that has not finished: a failure below cancels it, so later tests start from an idle
      // queue, and then reports the original failure.
      let unfinished: string | null = null;
      try {
        // A live session claim would refuse this legacy run until D3-7.
        const enqueued = await runtime("tests", { operation: "enqueue", projectId: registrationId, worktreePath: main, presetId, idempotencyKey: randomUUID() });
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
        expect(await claimState(), "the run left no claim").toBe("none");
      } catch (error) {
        // Best effort only: a cleanup failure is noted, never thrown in place of the original failure.
        if (unfinished) {
          try {
            const answer = await runtime("tests", { operation: "cancel", runId: unfinished, projectId: registrationId });
            if (answer.status !== 200) console.error(`Cleanup cancel answered ${answer.status}.`);
          } catch (cleanupError) { console.error(`Cleanup cancel failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`); }
        }
        throw error;
      }
      // None of it was a dashboard request, and none of it conferred a project role.
      expect(seen.length).toBe(direct);
      expect(seen.every(path => path === "/api/runtime/mutate" || path === "/api/runtime/tests")).toBe(true);
      await seesNoProject(page, maintainerId);

      // Sign-out discards the tab's binding before its one best-effort close, which presents exactly that binding with
      // `{}` ahead of the sign-out request. Afterwards the tab stores nothing and the held secret reads nothing.
      expect(await holdStoredSecret(page)).toBe(true);
      mark = sent.length;
      await signOut(page);
      await pwExpect.poll(() => sent.slice(mark).filter(entry => entry.page === page && entry.path === CLOSE).map(entry => [entry.session, entry.body]))
        .toEqual([[first, "{}"]]);
      const leaving = sent.slice(mark).filter(entry => entry.page === page).map(entry => entry.path);
      expect(leaving.indexOf(CLOSE), "the close precedes the sign-out request").toBeLessThan(leaving.indexOf("/api/auth/sign-out"));
      expect(lifecycleOf(sent.slice(mark), page).map(entry => entry.path)).toEqual([CLOSE]);
      expect(await tabStorage(page, maintainerId)).toEqual(STORES_NOTHING);
      expect(await presentHeld(page, "project.list", { limit: 100 })).toMatchObject({ status: 401, category: "unauthenticated" });
      await dropHeldSecret(page);
      await signedOut(page);
      mark = sent.length;
      await page.reload();
      await pwExpect(page.getByRole("heading", { name: "Account sign-in" })).toBeVisible();
      // The reloaded anonymous tab inherited nothing to resume, and opens or renews nothing.
      expect(await inheritedEntry(page)).toEqual({ present: false, sessionId: null });
      expect(lifecycleOf(sent.slice(mark), page).map(entry => entry.path)).toEqual([]);
      expect(await tabStorage(page, maintainerId)).toEqual(STORES_NOTHING);
    } finally {
      // Closing the context also closes any tab of it a failure left open.
      await context.close();
    }
  }, 120_000);

  it("shows a granted reader the real project, then nothing once the grant is revoked", async () => {
    const page = await browser!.newPage();
    const seen = recordRuntimeRequests(page);
    const { main, alternate, port } = fixture.projects[0]!;
    const heading = () => page.getByRole("heading", { name: runtimeProjectName, exact: true, level: 2 });
    const status = () => operation(page, "project.status", { projectId: runtimeProjectId, compact: false });
    const worktrees = () => operation(page, "project.worktrees", { projectId: runtimeProjectId });
    try {
      await observeGuiReads(page);
      await page.goto(publicOrigin);
      // Before any grant the legacy reader membership shows nothing.
      const before = await guiRead(page, "project.list", () => signIn(page, readerEmail, readerPassword));
      fromPage(before);
      expect(before.body).toEqual({ items: [], nextCursor: null });
      // The list presented the tab's binding, which the tab stores alone.
      const binding = before.session as Binding;
      expect(binding).toEqual({ sessionId: expect.stringMatching(SESSION_ID), digest: expect.stringMatching(DIGEST) });
      await onProjects(page);
      await pwExpect.poll(() => tabStorage(page, readerId)).toEqual(storesOnly(binding));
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
      // The reloaded tab continues its binding on the list and on the project's status.
      expect([listed!.session, shown!.session]).toEqual([binding, binding]);
      const registration = { registrationId, name: registrationName, port, phase: "stopped", claim: "none", mappingVersion: registrationMappingVersion };
      expect(listed!.body).toMatchObject({ nextCursor: null, items: [{ projectId: runtimeProjectId, name: runtimeProjectName, status: "active", registrationsTruncated: false, registrations: [registration] }] });
      expect((listed!.body as { items: unknown[] }).items).toHaveLength(1);
      const statusBody = { projectId: runtimeProjectId, name: runtimeProjectName, status: "active", writable: false, compact: false, registrationsTruncated: false,
        registrations: [{ ...registration, managedServer: expect.any(Boolean) }] };
      expect(shown!.body).toMatchObject(statusBody);
      await pwExpect(heading()).toBeVisible();
      await pwExpect(page.getByRole("heading", { name: registrationName, exact: true, level: 3 })).toBeVisible();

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
      expect(discovered.session).toEqual(binding);
      expect(discovered.body).toMatchObject({ projectId: runtimeProjectId, registrationsTruncated: false, registrations: [{ registrationId, discovery: "complete", worktreesTruncated: false }] });
      const paths = (discovered.body as { registrations: Array<{ worktrees: Array<{ path: string }> }> }).registrations[0]!.worktrees.map(tree => tree.path);
      expect([...paths].sort()).toEqual([main, alternate].sort());
      await pwExpect(page.getByText(alternate).first()).toBeVisible();
      expect(await operation(page, "test_preset.list", { registrationId })).toMatchObject({
        status: 200, body: { registrationId, worktrees: expect.arrayContaining([
          expect.objectContaining({ worktreePath: main, presets: expect.arrayContaining([expect.objectContaining({ id: "node:test", enqueueable: false })]) }),
        ]) },
      });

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
      // A role revocation is not a coordination refusal: the same binding reads the empty list.
      expect(refreshed.session).toEqual(binding);
      expect(refreshed.body).toEqual({ items: [], nextCursor: null });
      await pwExpect(heading()).toHaveCount(0);
      await pwExpect(page.getByRole("heading", { name: registrationName, exact: true, level: 3 })).toHaveCount(0);
      await pwExpect(page.getByRole("button", { name: "Load worktrees" })).toHaveCount(0);
      await pwExpect(page.getByText(alternate)).toHaveCount(0);
      // A status refusal seen while that list ran asks for one more list; the direct reads below wait for it.
      await guiReadsSettled(page);
      // No stale read survives: the same cookie is refused exactly as for a project that does not exist.
      expect(await status()).toMatchObject({ status: 404, body: NOT_FOUND });
      expect(await worktrees()).toMatchObject({ status: 404, body: NOT_FOUND });
      expect(await operation(page, "test_preset.list", { registrationId })).toMatchObject({ status: 404, body: NOT_FOUND });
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
    const runtimeSeen = recordRuntimeRequests(page);
    const knowledgeSeen = recordKnowledgeRequests(page);
    try {
      await observeGuiReads(page);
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
      await listsNoProject(page);
      // Neither the legacy runtime operator membership nor the Knowledge membership is a project role: no project,
      // no configuration panel.
      await seesNoProject(page, operatorId);
      await pwExpect(page.getByRole("heading", { name: runtimeProjectName, exact: true })).toHaveCount(0);
      await pwExpect(page.getByRole("heading", { name: "Configuration" })).toHaveCount(0);

      // Knowledge after the D3-2b cutover: the operator's legacy Knowledge membership is no authority any more. The
      // Knowledge view of the same session discovers projects through the shared list, which presents the tab's binding,
      // finds none and sends no Knowledge operation.
      const knowledgeSelect = page.getByLabel("Knowledge project", { exact: true });
      const taskLink = page.getByRole("link", { name: knowledgeTaskTitle, exact: true });
      const projectOption = page.getByRole("option", { name: knowledgeProjectName, exact: true });
      const discovered = await guiRead(page, "project.list", () => page.getByRole("tab", { name: "Knowledge" }).click());
      fromPage(discovered);
      expect(discovered.body).toEqual({ items: [], nextCursor: null });
      const binding = discovered.session as Binding;
      expect(binding).toEqual({ sessionId: expect.stringMatching(SESSION_ID), digest: expect.stringMatching(DIGEST) });
      await pwExpect.poll(() => tabStorage(page, operatorId)).toEqual(storesOnly(binding));
      // The selector and the help show only once the view's identity and project reads both answered.
      await pwExpect(knowledgeSelect).toHaveValue("");
      await pwExpect(page.getByText("The owner needs to create a knowledge project and grant you read access. No repository or server is required.", { exact: true })).toBeVisible();
      await pwExpect(projectOption).toHaveCount(0);
      await pwExpect(taskLink).toHaveCount(0);
      expect(knowledgeSeen.content, "no Knowledge operation without a listed project").toEqual([]);
      // The same cookie reads neither the project's tasks nor the seeded task: exactly like a project that does not exist.
      const tasksRead = () => operation(page, "knowledge.tasks", { projectId: knowledgeProjectId });
      const taskRead = () => operation(page, "knowledge.task", { projectId: knowledgeProjectId, taskId: knowledgeTaskId });
      expect(await tasksRead(), "tasks without a role").toMatchObject({ status: 404, body: NOT_FOUND });
      expect(await taskRead(), "the task without a role").toMatchObject({ status: 404, body: NOT_FOUND });
      // Every Knowledge request from here on is the dashboard's, until the direct reads after the grant.
      const sentBeforeGrant = knowledgeSeen.content.length;

      // A real reader role on the Knowledge project, granted by the live operator while the view is idle.
      const knowledgeGrant = await fixture.cliResult(["role", "grant", knowledgeProjectId, operatorId, "reader", "--expected-revision", "0"]);
      expect(knowledgeGrant.code, knowledgeGrant.stderr).toBe(0);
      const knowledgeGranted = JSON.parse(knowledgeGrant.stdout) as { revision: string };
      expect(knowledgeGranted).toEqual({ projectId: knowledgeProjectId, accountId: operatorId, role: "reader", granted: true, changed: true,
        revision: expect.stringMatching(ROLE_REVISION) });
      // The mounted view's own refresh, with the same cookie and binding: its discovery describes the reader and lists the
      // project, then the view selects it and reads its tasks and header on the operations surface. Discovery is proved
      // before the selection's reads are awaited, by named checks only, so a failure says which stage broke and why
      // without quoting an answer.
      const { described: shownIdentity, listed: shownList, tasks: shownTasks, header: shownHeader } = await knowledgeRefreshReads(page,
        () => page.getByRole("button", { name: "Refresh", exact: true }).click(), (described, listed) => {
          const identity = (typeof described.body === "object" && described.body !== null ? described.body : {}) as Record<string, unknown>;
          const actor = (identity.actor ?? {}) as Record<string, unknown>, fresh = (identity.freshLogin ?? {}) as Record<string, unknown>;
          const projects = Array.isArray(identity.projects) ? identity.projects as Array<{ projectId?: unknown; permissions?: unknown }> : [];
          const describedProblems = Object.entries({
            // The keys the dashboard's description parser requires exactly.
            "exact keys": Object.keys(identity).sort().join() === ["actor", "freshLogin", "fullAuthority", "installationPermissions", "listener", "mode", "projects", "projectsTruncated"].join(),
            "the operator as a human": actor.kind === "human" && actor.accountId === operatorId,
            "better-auth on the API listener": identity.mode === "better-auth" && identity.listener === "api",
            "no wider authority": identity.fullAuthority === false && Array.isArray(identity.installationPermissions) && identity.installationPermissions.length === 0
              && identity.projectsTruncated === false,
            "a human's fresh-login state": (fresh.state === "satisfied" && typeof fresh.validUntil === "string") || (fresh.state === "stale" && fresh.validUntil === null),
            "exactly the reader's permissions on the Knowledge project": projects.length === 1 && projects[0]!.projectId === knowledgeProjectId
              && Array.isArray(projects[0]!.permissions) && [...projects[0]!.permissions as string[]].sort().join() === READER_PERMISSIONS.join(),
          }).filter(([, held]) => !held).map(([check]) => check);
          expect(describedProblems, "Knowledge discovery: the unbound session.describe answer fails these checks").toEqual([]);
          const list = (typeof listed.body === "object" && listed.body !== null ? listed.body : {}) as Record<string, unknown>;
          const items = Array.isArray(list.items) ? list.items as Array<Record<string, unknown>> : [];
          const listedProblems = Object.entries({
            "one page": Object.keys(list).sort().join() === "items,nextCursor" && list.nextCursor === null,
            "exactly the Knowledge project": items.length === 1 && items[0]!.projectId === knowledgeProjectId && items[0]!.name === knowledgeProjectName
              && items[0]!.status === "active",
            "the item keys the dashboard's list parser requires exactly":
              items.length === 1 && Object.keys(items[0]!).sort().join() === "name,projectId,registrations,registrationsTruncated,status",
          }).filter(([, held]) => !held).map(([check]) => check);
          expect(listedProblems, "Knowledge discovery: the bound project.list answer fails these checks").toEqual([]);
        });
      // Discovery's identity read is the session's alone: it presents no binding.
      fromPage(shownIdentity);
      expect(shownIdentity.session, "the identity read presents no binding").toBeNull();
      for (const read of [shownList, shownTasks, shownHeader]) { fromPage(read); expect(read.session, "the read presents the tab's binding").toEqual(binding); }
      expect(shownList.body).toMatchObject({ nextCursor: null, items: [{ projectId: knowledgeProjectId, name: knowledgeProjectName, status: "active" }] });
      expect(shownTasks.body).toMatchObject({ nextOffset: null, total: 1, items: [{ id: knowledgeTaskId, projectId: knowledgeProjectId, title: knowledgeTaskTitle }] });
      expect(shownHeader.body).toMatchObject({ projectId: knowledgeProjectId, name: knowledgeProjectName, status: "active", writable: false });
      // The seeded task is on screen; a reader may not add one.
      await pwExpect(knowledgeSelect).toHaveValue(knowledgeProjectId);
      await pwExpect(projectOption).toHaveCount(1);
      await pwExpect(taskLink).toBeVisible();
      await pwExpect(page.getByText("This project is read only or archived.", { exact: true })).toBeVisible();
      await pwExpect(page.getByRole("button", { name: "Add task", exact: true })).toBeDisabled();
      const viewSent = knowledgeSeen.content.slice(sentBeforeGrant);
      expect(viewSent.length, "the view read Knowledge once the project was listed").toBeGreaterThan(0);
      expect(viewSent, "a backlog list reads only the tasks").toEqual(viewSent.map(() => `${KNOWLEDGE_OPERATIONS}tasks`));
      // The same cookie reads the whole task, and the description names exactly the reader's rights on that project.
      expect(await taskRead()).toMatchObject({ status: 200,
        body: { id: knowledgeTaskId, projectId: knowledgeProjectId, title: knowledgeTaskTitle, description: knowledgeTaskDescription } });
      const describedReader = await operation(page, "session.describe");
      expect(describedReader).toMatchObject({ status: 200, body: { actor: { kind: "human", accountId: operatorId }, fullAuthority: false, installationPermissions: [], projectsTruncated: false } });
      expect((describedReader.body as { projects: Array<{ projectId: string; permissions: string[] }> }).projects
        .map(({ projectId, permissions }) => ({ projectId, permissions: [...permissions].sort() }))).toEqual([{ projectId: knowledgeProjectId, permissions: READER_PERMISSIONS }]);
      await guiReadsSettled(page);

      // Revocation by the live operator; the reloaded tab continues its binding and loses the project, its tasks and its header.
      const knowledgeRevoke = await fixture.cliResult(["role", "revoke", knowledgeProjectId, operatorId, "reader", "--expected-revision", knowledgeGranted.revision]);
      expect(knowledgeRevoke.code, knowledgeRevoke.stderr).toBe(0);
      expect(JSON.parse(knowledgeRevoke.stdout)).toEqual({ projectId: knowledgeProjectId, accountId: operatorId, role: "reader", granted: false, changed: true,
        revision: expect.stringMatching(ROLE_REVISION) });
      // A reload, not the view's refresh: the reloaded view reads the tasks only after its identity, so exactly once.
      const lost = await guiReads(page, ["project.list", "knowledge.tasks", "project.status"], () => page.reload());
      for (const read of lost) expect(read.session, "a role revocation is not a coordination refusal").toEqual(binding);
      const [lostList, lostTasks, lostHeader] = lost as [GuiRead, GuiRead, GuiRead];
      fromPage(lostList); fromPage(lostTasks, 404); fromPage(lostHeader, 404);
      expect(lostList.body).toEqual({ items: [], nextCursor: null });
      expect(lostTasks.body).toMatchObject(NOT_FOUND);
      expect(lostHeader.body).toMatchObject(NOT_FOUND);
      await pwExpect(page.getByText("Could not read knowledge. Check your access and refresh the view.", { exact: true })).toBeVisible();
      await pwExpect(taskLink).toHaveCount(0);
      await pwExpect(projectOption).toHaveCount(0);
      await guiReadsSettled(page);
      await pwExpect.poll(() => tabStorage(page, operatorId)).toEqual(storesOnly(binding));
      expect(await tasksRead(), "tasks after the revocation").toMatchObject({ status: 404, body: NOT_FOUND });
      expect(await taskRead(), "the task after the revocation").toMatchObject({ status: 404, body: NOT_FOUND });
      await seesNoProject(page, operatorId);
      // No role is left for the rest of the flow, and the dashboard never asked a retired or legacy route.
      expect(await fixture.cliResult(["role", "list", knowledgeProjectId]).then(result => JSON.parse(result.stdout)))
        .toMatchObject({ projectId: knowledgeProjectId, items: [], nextCursor: null });
      expect(await fixture.cliResult(["account", "get", operatorId]).then(result => JSON.parse(result.stdout)))
        .toMatchObject({ account: { roles: { installation: [], projects: [] } } });
      expect(knowledgeSeen.legacy).toEqual([]);
      expect(runtimeSeen).toEqual([]);
      await page.getByRole("tab", { name: "Projects" }).click();
      await onProjects(page);
      await listsNoProject(page);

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
      // The CLI below shares the controller with the dashboard's first list of this visit.
      await listsNoProject(page);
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
      await listsNoProject(page);
      expect(await operation(page, "session.describe")).toMatchObject({ status: 200, body: { actor: { kind: "human", accountId: operatorId }, projects: [] } });
      expect(knowledgeSeen.legacy).toEqual([]);
      expect(runtimeSeen).toEqual([]);
    } finally {
      await page.close();
    }
  }, 240_000);

  it("takes, extends and releases a claim from the account panel under a project operator role, and starts nothing", async () => {
    // The first proof shows the maintainer's legacy operator membership confers no claim. Here the live operator grants
    // that account the contract's operator role on the runtime project, and the account's own Projects panel takes,
    // extends and releases the registration's claim with the tab's binding. The role has no `runtime:administer`, so no
    // forced action is offered, and nothing in the flow starts the managed server. This proof runs last: the operator
    // proof's restart leaves the provider's sign-in rate limit room for its one sign-in.
    const page = await browser!.newPage();
    const runtimeSeen = recordRuntimeRequests(page);
    const claimSent = recordClaimOperations(page);
    const { main, alternate, port } = fixture.projects[0]!;
    const roles = async () => {
      const result = await fixture.cliResult(["role", "list", runtimeProjectId]);
      expect(result.code, result.stderr).toBe(0);
      return JSON.parse(result.stdout) as { projectId: string; revision: string; items: unknown[]; nextCursor: string | null };
    };
    /** The registration as an unbound `project.status` of the same cookie releases it: no binding, so never `own`. */
    const unboundRegistration = async () => {
      const read = await operation(page, "project.status", { projectId: runtimeProjectId, compact: false });
      expect(read.status, "the unbound project.status").toBe(200);
      const { registrations } = read.body as { registrations: Array<Record<string, unknown>> };
      expect(registrations).toHaveLength(1);
      return registrations[0]!;
    };
    const sentInput = (sent: ClaimSent) => JSON.parse(sent.input ?? "null") as unknown;
    const item = page.locator(`[data-project-registration="${registrationId}"]`);
    const controls = item.locator(`[data-registration-controls="${registrationId}"]`);
    const action = (name: string) => controls.getByRole("button", { name, exact: true });
    const absent = async (names: readonly string[]) => { for (const name of names) await pwExpect(action(name), name).toHaveCount(0); };
    const claimField = item.locator("div", { has: page.locator("dt", { hasText: /^Claim$/ }) }).locator("dd");
    const notice = page.locator("[data-registration-notice]");
    const FORCED = ["Force release", "Force stop"];
    const RUNNING = ["Stop", "Restart", "Switch"];
    // Cleanup state: the role this proof granted and has not revoked yet, and whether its tab may hold a claim. A
    // failure releases the claim as its holder and revokes the role, then reports the original failure.
    let grantedRevision: string | null = null;
    let mayHold = false;
    try {
      const before = await roles();
      expect(before, "no project role before this proof").toMatchObject({ projectId: runtimeProjectId, items: [], nextCursor: null });
      expect(await claimState(), "no claim before this proof").toBe("none");
      const grant = await fixture.cliResult(["role", "grant", runtimeProjectId, maintainerId, "operator", "--expected-revision", before.revision]);
      expect(grant.code, grant.stderr).toBe(0);
      const granted = JSON.parse(grant.stdout) as { revision: string };
      grantedRevision = granted.revision;
      expect(granted).toEqual({ projectId: runtimeProjectId, accountId: maintainerId, role: "operator", granted: true, changed: true,
        revision: expect.stringMatching(ROLE_REVISION) });

      await page.goto(publicOrigin);
      await signIn(page, maintainerEmail, maintainerPassword);
      await onProjects(page);
      await pwExpect(page.getByRole("heading", { name: runtimeProjectName, exact: true, level: 2 })).toBeVisible();
      await pwExpect(page.getByRole("heading", { name: registrationName, exact: true, level: 3 })).toBeVisible();
      // Exactly the operator role's rights on the project, and no installation permission.
      const described = await operation(page, "session.describe");
      expect(described).toMatchObject({ status: 200, body: { actor: { kind: "human", accountId: maintainerId }, mode: "better-auth", listener: "api",
        fullAuthority: false, installationPermissions: [], projectsTruncated: false } });
      expect((described.body as { projects: Array<{ projectId: string; permissions: string[] }> }).projects
        .map(({ projectId, permissions }) => ({ projectId, permissions: [...permissions].sort() }))).toEqual([{ projectId: runtimeProjectId, permissions: OPERATOR_PERMISSIONS }]);
      await pwExpect(claimField).toHaveText("none");
      // Nothing is offered or sent until the account asks for the controls.
      await pwExpect(item.locator("[data-registration-controls]")).toHaveCount(0);
      await pwExpect(page.getByRole("button", { name: "Lock", exact: true })).toHaveCount(0);

      // The discovered worktrees become targets; the controls read the role's permissions when asked.
      await page.getByRole("button", { name: "Load worktrees", exact: true }).click();
      await pwExpect(page.getByText(alternate).first()).toBeVisible();
      const toggle = page.locator("[data-account-controls-toggle]");
      await pwExpect(toggle).toHaveText("Claims and server control");
      await toggle.click();
      await pwExpect(toggle).toHaveAttribute("aria-expanded", "true");
      await pwExpect(controls).toBeVisible({ timeout: 15_000 });
      const target = controls.getByLabel("Worktree", { exact: true });
      await pwExpect(target.locator("option")).toHaveCount(2);
      await target.selectOption(main);
      await pwExpect(target).toHaveValue(main);
      // Unclaimed and stopped: the role offers a claim and a start, no holder action and nothing forced.
      await pwExpect(action("Lock")).toBeEnabled();
      await pwExpect(action("Start")).toBeEnabled();
      await absent(["Extend", "Release", ...FORCED, ...RUNNING]);
      expect(claimSent, "nothing was sent before the account acted").toEqual([]);

      // The claim: one keyed acquisition of the chosen worktree, under the tab's binding.
      mayHold = true;
      await action("Lock").click();
      await pwExpect(notice).toHaveText(`${registrationName}: lock acquired.`, { timeout: 15_000 });
      await pwExpect(action("Release")).toBeVisible({ timeout: 15_000 });
      // The holder's actions: extend and release; a start is still the holder's own choice, and nothing is forced.
      await pwExpect(action("Extend")).toBeEnabled();
      await pwExpect(action("Release")).toBeEnabled();
      await pwExpect(action("Start")).toBeEnabled();
      await absent(["Lock", ...FORCED, ...RUNNING]);
      await pwExpect(claimField).toHaveText(`own · person ${maintainerId}`);
      const stored = await tabStorage(page, maintainerId);
      expect(stored.entry, "the tab stores its binding").toMatchObject({ scope: "account", account: true, sessionId: expect.stringMatching(SESSION_ID), digest: expect.stringMatching(DIGEST) });
      const entry = stored.entry as Exclude<TabStorage["entry"], null | "malformed">;
      const binding: Binding = { sessionId: entry.sessionId!, digest: entry.digest! };
      expect(claimSent.map(sent => [sent.operation, sent.session, sent.keyed, sentInput(sent)])).toEqual([
        ["claim.acquire", binding, true, { registrationId, worktreePath: main, expectedMappingVersion: registrationMappingVersion }],
      ]);
      expect(await claimSent[0]!.status, "the acquisition was answered").toBe(200);
      // The controller holds the claim for the tab's session, not for the account: an unbound read of the same cookie
      // sees another session's claim on the chosen worktree, held by this human, with no claim ID to act on.
      expect(await claimState(), "the claim is held").toBe("other");
      const held = await unboundRegistration();
      expect(held).toMatchObject({ registrationId, phase: "stopped", claim: "other", claimWorktreePath: main, claimHolder: { kind: "human", accountId: maintainerId } });
      for (const key of ["ownClaim", "forceReleaseClaimId"]) expect(held, key).not.toHaveProperty(key);
      // A claim only reserves: the server is still stopped and its port closed.
      await pwExpect(item).toContainText("Stopped");
      expect(await portOpen(port), "the claim started no server").toBe(false);

      // The holder extends its claim: one unkeyed renewal of the same claim under the same binding.
      await action("Extend").click();
      await pwExpect(notice).toHaveText(`${registrationName}: claim extended.`, { timeout: 15_000 });
      await pwExpect(action("Release")).toBeEnabled();
      const claimId = (sentInput(claimSent[1]!) as { claimId?: unknown } | null)?.claimId;
      expect(claimId, "the renewal names the claim").toEqual(expect.stringMatching(SESSION_ID));
      expect(claimSent.slice(1).map(sent => [sent.operation, sent.session, sent.keyed, sentInput(sent)])).toEqual([
        ["claim.renew", binding, false, { registrationId, claimId }],
      ]);
      expect(await claimSent[1]!.status, "the renewal was answered").toBe(200);
      expect(await claimState(), "the claim is still held").toBe("other");

      // The holder releases it: one keyed release of the same claim; the panel offers a new claim again.
      await action("Release").click();
      await pwExpect(notice).toHaveText(`${registrationName}: lock released.`, { timeout: 15_000 });
      await pwExpect(action("Lock")).toBeEnabled({ timeout: 15_000 });
      await absent(["Extend", "Release", ...FORCED, ...RUNNING]);
      await pwExpect(claimField).toHaveText("none");
      expect(claimSent.slice(2).map(sent => [sent.operation, sent.session, sent.keyed, sentInput(sent)])).toEqual([
        ["claim.release", binding, true, { registrationId, claimId }],
      ]);
      expect(await claimSent[2]!.status, "the release was answered").toBe(200);
      expect(await claimState(), "the release cleared the claim").toBe("none");
      mayHold = false;
      const cleared = await unboundRegistration();
      expect(cleared).toMatchObject({ registrationId, phase: "stopped", claim: "none" });
      for (const key of ["claimWorktreePath", "claimHolder", "ownClaim", "forceReleaseClaimId"]) expect(cleared, key).not.toHaveProperty(key);
      expect(await portOpen(port), "the flow started no server").toBe(false);
      // Only those three claim operations, no runtime operation, and no deferred runtime route.
      expect(claimSent.map(sent => sent.operation)).toEqual(["claim.acquire", "claim.renew", "claim.release"]);
      expect(runtimeSeen).toEqual([]);

      // The live operator revokes the role again; the account is left with no project role.
      const revoke = await fixture.cliResult(["role", "revoke", runtimeProjectId, maintainerId, "operator", "--expected-revision", granted.revision]);
      expect(revoke.code, revoke.stderr).toBe(0);
      grantedRevision = null;
      expect(JSON.parse(revoke.stdout)).toEqual({ projectId: runtimeProjectId, accountId: maintainerId, role: "operator", granted: false, changed: true,
        revision: expect.stringMatching(ROLE_REVISION) });
      expect(await roles()).toMatchObject({ projectId: runtimeProjectId, items: [], nextCursor: null });
      expect(await fixture.cliResult(["account", "get", maintainerId]).then(result => JSON.parse(result.stdout)))
        .toMatchObject({ account: { roles: { installation: [], projects: [] } } });
      await seesNoProject(page, maintainerId);
      await signOut(page);
      await signedOut(page);
    } catch (error) {
      // Best effort only: a cleanup failure is noted, never thrown in place of the original failure.
      if (mayHold) {
        try {
          const outcome = await releaseOwnClaim(page, runtimeProjectId, registrationId);
          if (outcome !== "released") console.error(`Cleanup release: ${outcome}.`);
        } catch (cleanupError) { console.error(`Cleanup release failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`); }
      }
      if (grantedRevision !== null) {
        try {
          const revoked = await fixture.cliResult(["role", "revoke", runtimeProjectId, maintainerId, "operator", "--expected-revision", grantedRevision]);
          if (revoked.code !== 0) console.error(`Cleanup revoke exited with ${String(revoked.code)}.`);
        } catch (cleanupError) { console.error(`Cleanup revoke failed: ${cleanupError instanceof Error ? cleanupError.message : String(cleanupError)}`); }
      }
      throw error;
    } finally {
      await page.close();
    }
  }, 120_000);
});
