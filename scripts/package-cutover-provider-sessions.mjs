// The browser sessions of a 0.2.0 installation in account mode, before and after its upgrade. The released controller
// signs its owner and its second person in. The candidate is then asked what those two sessions are still worth, before
// any new sign-in can hide the answer, and after that it signs three people in and refuses the three old tokens.
// Requests go to a loopback listener only, each on its own connection, with the Host and the Origin of the HTTPS address
// that a proxy would serve. Credentials, addresses and answers stay here, and every failure is fixed text.
import { request as httpRequest } from "node:http";
import { isDeepStrictEqual } from "node:util";
import { check, parse } from "./package-archive-compare.mjs";

const BASELINE = "0.2.0", ORIGIN = "https://controller.test", AUTHORITY = "controller.test";
const REQUEST_MS = 20_000;
/** The candidate's own ceiling for one answer of an operation. */
const RESPONSE_BYTES = 256 * 1024;
/** How long the candidate calls a sign-in fresh, from the sign-in itself and not from the upgrade or a later request. */
const FRESH_LOGIN_MS = 600_000;
const LOOPBACK = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/;
const SESSION_COOKIE = "__Secure-wtc.session_token";
/** The cookie value both versions let out, within the size a browser keeps. */
const COOKIE_VALUE = /^[\x21\x23-\x2b\x2d-\x3a\x3c-\x5b\x5d-\x7e]{16,4096}$/;
const ACCOUNT_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,159}$/;
/** A release issues one kind of credential for the installation and another for an owner or an agent. */
const INSTALLATION = /^wsi_[0-9a-f-]{36}_[0-9a-f]{64}$/, IDENTITY = /^wts_[0-9a-f-]{36}_[0-9a-f]{64}$/;
/** Every installation permission of the candidate, in its order. Its `admin` role holds them all. */
const ADMIN_PERMISSIONS = Object.freeze(["accounts:manage", "projects:create", "capacity:read", "capacity:write", "settings:write",
  "backups:manage", "workers:manage", "diagnostics:read", "vault:recover"]);
/**
 * What `admin` holds on every project without a grant there, in the candidate's order. These are all project permissions
 * but `secrets:read`, `secrets:write` and `worker:execute`, which only a grant on the project gives.
 */
const ADMIN_PROJECT_PERMISSIONS = Object.freeze(["project:read", "project:manage", "logs:read", "storage:read", "storage:manage", "config:read", "config:write",
  "profiles:select", "claims:manage", "runtime:control", "runtime:administer", "tests:run", "tests:read", "knowledge:read", "knowledge:write", "knowledge:approve",
  "knowledge:export", "knowledge:import", "attachments:read", "attachments:write", "roles:manage"]);

const text = value => typeof value === "string" && value.length > 0;
const same = (actual, expected, problem) => check(isDeepStrictEqual(actual, expected), problem);
const refusal = reason => ({ error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } });

/** The port of a loopback listener. No other address gets a credential. */
function portOf(url) {
  const port = Number(typeof url === "string" ? LOOPBACK.exec(url)?.[1] : undefined);
  check(port <= 65_535, "provider sessions need a loopback address");
  return port;
}
/** One request on a connection of its own. Null when the answer is too long. Node's client keeps the given Host, which `fetch` may not. */
function exchange(port, method, path, headers, body) {
  return new Promise((accept, reject) => {
    const request = httpRequest({ host: "127.0.0.1", port, method, path, headers, agent: false, signal: AbortSignal.timeout(REQUEST_MS) }, response => {
      const chunks = [];
      let bytes = 0;
      response.on("error", reject);
      response.on("data", chunk => {
        bytes += chunk.length;
        if (bytes > RESPONSE_BYTES) { accept(null); request.destroy(); } else chunks.push(chunk);
      });
      response.on("end", () => accept({ status: response.statusCode, cookies: response.headers["set-cookie"] ?? [], text: Buffer.concat(chunks).toString("utf8") }));
    });
    request.on("error", reject);
    request.end(body);
  });
}
async function call(port, method, path, { cookie, bearer, input } = {}) {
  const body = input === undefined ? undefined : JSON.stringify(input);
  let answer;
  try {
    answer = await exchange(port, method, path, { Host: AUTHORITY, Origin: ORIGIN,
      ...(body === undefined ? {} : { "Content-Type": "application/json", "Content-Length": Buffer.byteLength(body) }),
      ...(cookie === undefined ? {} : { Cookie: `${SESSION_COOKIE}=${cookie}` }),
      ...(bearer === undefined ? {} : { Authorization: `Bearer ${bearer}` }) }, body);
  } catch { throw new Error("archive: provider session request got no answer"); }
  check(answer !== null, "provider session request was answered with too much");
  return { status: answer.status, cookies: answer.cookies, body: parse(answer.text, "provider session request was answered without JSON") };
}
const describe = (port, credential) => call(port, "POST", "/api/operations/session.describe", { ...credential, input: {} });

function checkPeople(people) {
  check(people.every(person => text(person?.id) && ACCOUNT_ID.test(person.id) && text(person.email) && text(person.password)), "provider sessions lack an account");
  for (const key of ["id", "email"]) check(new Set(people.map(person => person[key])).size === people.length, "provider sessions need separate accounts");
}

/** The one session cookie of a finished sign-in. A second factor, which no account here has, would set another one. */
function sessionCookie(lines, who) {
  const live = lines.filter(each => !/;\s*Max-Age=0(?:;|$)/i.test(each)), [line] = live;
  check(live.length === 1 && line.startsWith(`${SESSION_COOKIE}=`), `${who} sign-in did not set one session cookie`);
  const [pair, ...attributes] = line.split(";").map(part => part.trim()), names = attributes.map(attribute => attribute.toLowerCase());
  check(["path=/", "secure", "httponly", "samesite=strict"].every(name => names.includes(name)) && !names.some(name => name.startsWith("domain")), `${who} session cookie is not protected`);
  const value = pair.slice(SESSION_COOKIE.length + 1);
  check(COOKIE_VALUE.test(value), `${who} session cookie is unusable`);
  return value;
}
async function signIn(port, { email, password }, who) {
  const { status, cookies, body } = await call(port, "POST", "/api/auth/sign-in/email", { input: { email, password } });
  check(status === 200, `${who} sign-in was refused`);
  // Exactly this: no token, password or pending factor in the answer.
  same(body, { authenticated: true }, `${who} sign-in was answered differently`);
  return sessionCookie(cookies, who);
}

/** The released controller names the account of a cookie, its stored kind and how it signed in. */
async function proveReleased(port, cookie, { id }, kind) {
  const { status, body } = await call(port, "GET", "/api/auth/get-session", { cookie });
  check(status === 200 && body?.authenticated === true, `released ${kind} session is not signed in`);
  same(body.principal, { id, kind }, `released ${kind} session belongs to another account`);
  same(body.authentication, { method: "password", factors: 1 }, `released ${kind} session has another strength`);
  check(Date.parse(body.expiresAt) > Date.now(), `released ${kind} session has ended`);
}

/**
 * Signs the owner and the second person of a seeded 0.2.0 installation in on its own controller, which then stops.
 * Returns their two session cookies for `checkProviderSessions`. Nothing else may read or print them.
 */
export async function releasedSessions(ctx, instance, seed) {
  checkPeople([seed?.owner, seed?.human]);
  return ctx.serve(BASELINE, instance, ["--public-url", ORIGIN], async ({ url }) => {
    const port = portOf(url);
    // Without a cookie there is no session, so the identities below come from the cookies.
    const anonymous = await call(port, "GET", "/api/auth/get-session");
    check(anonymous.status === 200, "released session check without a cookie failed");
    same(anonymous.body, { authenticated: false }, "released controller has a session without a cookie");
    const owner = await signIn(port, seed.owner, "released owner"), human = await signIn(port, seed.human, "released human");
    check(owner !== human, "released sign-ins share a session");
    // Both are proved after both sign-ins, so the second one did not end the first.
    await proveReleased(port, owner, seed.owner, "owner");
    await proveReleased(port, human, seed.human, "human");
    return Object.freeze({ owner, human });
  });
}

/** The caller is this human account, with the candidate's one administrator role or with no authority at all. */
function checkDescription(body, id, admin, who) {
  same([body?.actor, body?.mode, body?.listener], [{ kind: "human", accountId: id }, "better-auth", "api"], `${who} session belongs to another account`);
  check(body.fullAuthority === false && body.projectsTruncated === false && Array.isArray(body.projects), `${who} session has another authority`);
  same(body.installationPermissions, admin ? ADMIN_PERMISSIONS : [], `${who} session has other installation permissions`);
  if (!admin) { check(body.projects.length === 0, `${who} session still sees a project`); return; }
  // An administrator sees every project, each once, with what the role gives there. The upgrade leaves no project grant to add to it.
  const ids = body.projects.map(project => project?.projectId);
  check(ids.length > 0 && ids.every(text) && new Set(ids).size === ids.length, `${who} session has another project list`);
  for (const { permissions } of body.projects) same(permissions, ADMIN_PROJECT_PERMISSIONS, `${who} session has other project permissions`);
}

/**
 * A session keeps the age of its own sign-in at `at`, and the candidate decides at one instant from `before` to `after`.
 * So it may be fresh only if it still was before the request, and stale only if it was by the answer. Both hold when the
 * request spans the end of the window. Each state has one deadline.
 */
function checkInheritedFreshness(freshLogin, at, before, after, who) {
  const allowed = [];
  if (before >= at && before - at < FRESH_LOGIN_MS) allowed.push({ state: "satisfied", validUntil: new Date(at + FRESH_LOGIN_MS).toISOString() });
  if (after - at >= FRESH_LOGIN_MS) allowed.push({ state: "stale", validUntil: null });
  check(allowed.some(expected => isDeepStrictEqual(freshLogin, expected)), `${who} session has another fresh login`);
}
/** The candidate takes a cookie of 0.2.0 for the same account with its present authority and its first sign-in time, or plainly refuses it. Both are results. */
async function inheritedStatus(port, cookie, at, { id }, admin, who) {
  const before = Date.now(), { status, body } = await describe(port, { cookie }), after = Date.now();
  check(status === 200 || status === 401, `${who} session was neither served nor refused`);
  if (status === 200) {
    checkDescription(body, id, admin, who);
    checkInheritedFreshness(body.freshLogin, at, before, after, who);
  } else same(body, refusal("invalid_credential"), `${who} session was refused differently`);
  return status;
}

/**
 * Checks a served candidate whose provider was replaced. `cookies` are those of `releasedSessions`, and `enrolled` is an
 * account made and enrolled by the candidate, which holds no role. `authenticatedAt` is `{ owner, human }`, the sign-in
 * times in epoch milliseconds that the released installation stored for those cookies. The old sessions come before any
 * new sign-in, and only the public status, which takes no credential, comes before them. Returns numbers only.
 */
export async function checkProviderSessions(url, seed, cookies, enrolled, authenticatedAt) {
  const port = portOf(url);
  checkPeople([seed?.owner, seed?.human, enrolled]);
  const old = [cookies?.owner, cookies?.human], identities = [seed.ownerToken, seed.agent?.token];
  check(old.every(cookie => typeof cookie === "string" && COOKIE_VALUE.test(cookie)) && old[0] !== old[1], "provider sessions lack a released cookie");
  check(identities.every(token => typeof token === "string" && IDENTITY.test(token)) && identities[0] !== identities[1]
    && typeof seed.installationToken === "string" && INSTALLATION.test(seed.installationToken), "provider sessions lack a released token");
  const ownerAt = authenticatedAt?.owner, humanAt = authenticatedAt?.human, now = Date.now();
  check([ownerAt, humanAt].every(at => Number.isSafeInteger(at) && at > 0 && at <= now), "provider sessions lack a released sign-in time");

  const served = await call(port, "GET", "/api/auth/status");
  check(served.status === 200, "candidate sign-in status was not served");
  same(served.body, { mode: "better-auth", loginAvailable: true }, "candidate does not offer account sign-in");

  const ownerCookie = await inheritedStatus(port, cookies.owner, ownerAt, seed.owner, true, "inherited owner");
  const humanCookie = await inheritedStatus(port, cookies.human, humanAt, seed.human, false, "inherited human");
  // Nobody was given this cookie. Its refusal shows that a session served above was served for its value.
  const invented = await describe(port, { cookie: "invented-session-value" });
  check(invented.status === 401, "candidate served an invented cookie");
  same(invented.body, refusal("invalid_credential"), "candidate refused an invented cookie differently");

  const seen = new Set(old);
  let freshLogins = 0;
  for (const [person, admin, who] of [[seed.owner, true, "fresh owner"], [seed.human, false, "fresh human"], [enrolled, false, "fresh enrolled"]]) {
    const cookie = await signIn(port, person, who);
    check(!seen.has(cookie), `${who} sign-in repeated a session`);
    seen.add(cookie);
    const { status, body } = await describe(port, { cookie });
    check(status === 200, `${who} session was not served`);
    checkDescription(body, person.id, admin, who);
    check(body.freshLogin?.state === "satisfied", `${who} session is not a fresh login`);
    freshLogins += 1;
  }

  let rejectedTokens = 0;
  // The first two are of a kind this mode reads, so they are refused as credentials. The third is refused for its kind alone.
  for (const [bearer, reason, who] of [[seed.ownerToken, "invalid_credential", "owner"], [seed.agent.token, "invalid_credential", "agent"],
    [seed.installationToken, "installation_token_in_account_mode", "installation"]]) {
    const { status, body } = await describe(port, { bearer });
    check(status === 401, `candidate did not refuse the old ${who} token`);
    same(body, refusal(reason), `candidate refused the old ${who} token differently`);
    rejectedTokens += 1;
  }
  return { ownerCookie, humanCookie, freshLogins, rejectedTokens };
}
