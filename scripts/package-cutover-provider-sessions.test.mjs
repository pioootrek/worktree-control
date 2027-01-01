import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { safeFailure } from "./package-archive-baselines.mjs";
import { checkProviderSessions, releasedSessions } from "./package-cutover-provider-sessions.mjs";

const UUID = "00000000-0000-4000-8000-000000000000", SESSION = "__Secure-wtc.session_token";
const SEED = Object.freeze({
  owner: { id: "owner-1", email: "owner@example.test", password: "synthetic owner password" },
  human: { id: "human-1", email: "human@example.test", password: "synthetic human password" },
  agent: { id: "agent-1", token: `wts_${UUID}_${"a".repeat(64)}` },
  ownerToken: `wts_${UUID}_${"b".repeat(64)}`, installationToken: `wsi_${UUID}_${"c".repeat(64)}`,
});
const ENROLLED = Object.freeze({ id: "enrolled-1", email: "enrolled@example.test", password: "synthetic enrolled password" });
const PEOPLE = [SEED.owner, SEED.human, ENROLLED];
const COOKIES = Object.freeze({ owner: "released-owner-session.c2lnbmVk%3D", human: "released-human-session.c2lnbmVk%3D" });
/** Sign-ins of hours ago, which are no fresh logins. */
const HOURS_AGO = Object.freeze({ owner: Date.now() - 3 * 3_600_000, human: Date.now() - 2 * 3_600_000 });
const STALE = Object.freeze({ state: "stale", validUntil: null });
const INSTALLATION_PERMISSIONS = ["accounts:manage", "projects:create", "capacity:read", "capacity:write", "settings:write", "backups:manage", "workers:manage", "diagnostics:read", "vault:recover"];
// Written out here, so that neither the module nor the product can change what these tests expect.
const PROJECT_PERMISSIONS = ["project:read", "project:manage", "logs:read", "storage:read", "storage:manage", "config:read", "config:write",
  "profiles:select", "claims:manage", "runtime:control", "runtime:administer", "tests:run", "tests:read", "knowledge:read", "knowledge:write", "knowledge:approve",
  "knowledge:export", "knowledge:import", "attachments:read", "attachments:write", "roles:manage"];
const PROTECTED = "Max-Age=28800; Path=/; HttpOnly; Secure; SameSite=Strict";
const SECRETS = [...PEOPLE.flatMap(({ email, password }) => [email, password]), SEED.agent.token, SEED.ownerToken, SEED.installationToken, ...Object.values(COOKIES)];

/** A failure with exactly this text, which the report may carry as it is. */
const refused = message => error => {
  assert.equal(error.message, `archive: ${message}`);
  assert.equal(safeFailure(error), error.message);
  assert.ok(!SECRETS.some(secret => error.message.includes(secret)));
  return true;
};
const refusal = reason => ({ status: 401, body: { error: { category: "unauthenticated", status: 401, reason, retry: "reauthenticate", effect: null } } });
const cookieLine = (value, attributes = PROTECTED) => `${SESSION}=${value}; ${attributes}`;

/**
 * A loopback controller. `answer` gets what one request presented and returns its status, body and cookies, or `dropped`
 * for no answer at all. Every request must name the public address and come on a connection of its own.
 */
async function controller(t, answer) {
  const requests = [], sockets = new Set();
  const server = createServer((request, response) => {
    let text = "";
    request.setEncoding("utf8").on("data", chunk => { text += chunk; }).on("end", () => {
      const { headers, method, url } = request, post = method === "POST";
      const seen = { path: url, method, cookie: headers.cookie?.slice(SESSION.length + 1) ?? null, bearer: headers.authorization?.slice("Bearer ".length) ?? null, input: post ? JSON.parse(text) : null };
      requests.push(seen);
      // A wrong request gets an answer that no check accepts.
      const proper = headers.host === "controller.test" && headers.origin === "https://controller.test" && headers.connection === "close" && !sockets.has(request.socket)
        && headers["content-type"] === (post ? "application/json" : undefined) && (post || text === "") && (headers.cookie === undefined || headers.cookie.startsWith(`${SESSION}=`));
      sockets.add(request.socket);
      const reply = proper ? answer(seen) : { status: 421, body: { code: "improper_request" } };
      if (reply.dropped) { request.socket.destroy(); return; }
      response.writeHead(reply.status, { "Content-Type": "application/json", ...(reply.cookies ? { "Set-Cookie": reply.cookies } : {}) });
      response.end(reply.text ?? JSON.stringify(reply.body));
    });
  });
  await new Promise(accept => server.listen(0, "127.0.0.1", accept));
  t.after(() => new Promise(accept => { server.close(accept); server.closeAllConnections(); }));
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

/** Signs a known person in with a session of its own, or refuses. */
function accounts(prefix) {
  const sessions = new Map();
  let issued = 0;
  return { sessions, signIn({ input }) {
    const person = PEOPLE.find(({ email, password }) => input.email === email && input.password === password);
    if (!person) return { status: 401, body: { code: "authentication_failed" } };
    const value = `${prefix}-session-${issued += 1}.c2lnbmVk%3D`;
    sessions.set(value, person.id);
    return { status: 200, body: { authenticated: true }, cookies: [cookieLine(value)] };
  } };
}

/** The released controller as far as the module asks it. `fault` may replace the answer to one request. */
async function released(t, fault = () => undefined) {
  const { sessions, signIn } = accounts("released"), served = [];
  const answer = seen => {
    if (seen.path === "/api/auth/sign-in/email" && seen.method === "POST") return signIn(seen);
    assert.deepEqual([seen.path, seen.method], ["/api/auth/get-session", "GET"]);
    const id = sessions.get(seen.cookie);
    return { status: 200, body: id === undefined ? { authenticated: false } : { authenticated: true, principal: { id, kind: id === SEED.owner.id ? "owner" : "human" },
      expiresAt: new Date(Date.now() + 3_600_000).toISOString(), authentication: { method: "password", factors: 1 } } };
  };
  const { url, requests } = await controller(t, seen => { const normal = answer(seen); return fault(seen, normal) ?? normal; });
  const instance = Object.freeze({}), ctx = Object.freeze({ async serve(pkg, target, extra, action, ...rest) {
    served.push([pkg, target === instance, extra, rest]);
    return action(Object.freeze({ url }));
  } });
  return { run: (seed = SEED) => releasedSessions(ctx, instance, seed), requests, served, sessions };
}

const description = (id, admin) => ({ actor: { kind: "human", accountId: id }, mode: "better-auth", listener: "api", fullAuthority: false,
  installationPermissions: admin ? INSTALLATION_PERMISSIONS : [], projects: admin ? ["project-1", "project-2"].map(projectId => ({ projectId, permissions: PROJECT_PERMISSIONS })) : [], projectsTruncated: false,
  freshLogin: { state: "satisfied", validUntil: new Date(Date.now() + 600_000).toISOString() } });
/** Project lists that no administrator without a project grant has, each with the end of its failure. */
const WRONG_PROJECTS = (() => {
  const project = (projectId, permissions = PROJECT_PERMISSIONS) => ({ projectId, permissions }), list = "another project list", held = "other project permissions";
  const without = name => PROJECT_PERMISSIONS.filter(permission => permission !== name), before = (name, added) => PROJECT_PERMISSIONS.flatMap(permission => permission === name ? [added, permission] : [permission]);
  return [
    [[], list], [[null], list], [[project("")], list], [[project(7)], list], [[project(undefined)], list],
    [[project("project-1"), project("project-1")], list], [[project("project-1"), project("project-2"), project("project-1")], list],
    // The added names stand where the candidate's order puts them, so only their presence is wrong.
    [[project("project-1", before("roles:manage", "secrets:read"))], held], [[project("project-1", before("roles:manage", "secrets:write"))], held],
    [[project("project-1", [...PROJECT_PERMISSIONS, "worker:execute"])], held],
    ...PROJECT_PERMISSIONS.map(name => [[project("project-1", without(name))], held]),
    [[project("project-1", ["roles:manage"])], held], [[project("project-1", [])], held], [[project("project-1", null)], held], [[{ projectId: "project-1" }], held],
    [[project("project-1", [...PROJECT_PERMISSIONS].reverse())], held], [[project("project-1", [...PROJECT_PERMISSIONS, "roles:manage"])], held],
    // Every project counts, not only the first.
    [[project("project-1"), project("project-2", before("roles:manage", "secrets:write"))], held], [[project("project-1"), project("project-2", without("project:manage"))], held],
  ];
})();
/** The candidate as far as the module asks it. `inherited` says which released sessions it still accepts. */
async function candidate(t, { inherited = ["owner", "human"], fault = () => undefined } = {}) {
  const { sessions, signIn } = accounts("candidate");
  for (const who of inherited) sessions.set(COOKIES[who], SEED[who].id);
  const answer = seen => {
    if (seen.path === "/api/auth/sign-in/email") return signIn(seen);
    if (seen.path === "/api/auth/status" && seen.method === "GET") return { status: 200, body: { mode: "better-auth", loginAvailable: true } };
    assert.deepEqual([seen.path, seen.method, seen.input], ["/api/operations/session.describe", "POST", {}]);
    if (seen.bearer !== null) return refusal(seen.bearer.startsWith("wsi_") ? "installation_token_in_account_mode" : "invalid_credential");
    const id = sessions.get(seen.cookie);
    if (id === undefined) return refusal("invalid_credential");
    const body = description(id, id === SEED.owner.id);
    // A session of hours ago is a session, and no fresh login.
    return { status: 200, body: Object.values(COOKIES).includes(seen.cookie) ? { ...body, freshLogin: STALE } : body };
  };
  const { url, requests } = await controller(t, seen => { const normal = answer(seen); return fault(seen, normal) ?? normal; });
  return { url, requests, run: (seed = SEED, cookies = COOKIES, enrolled = ENROLLED, authenticatedAt = HOURS_AGO) => checkProviderSessions(url, seed, cookies, enrolled, authenticatedAt) };
}

test("the released controller signs both people in and names them by their cookies", async t => {
  const { run, requests, served, sessions } = await released(t), cookies = await run();
  assert.deepEqual(served, [["0.2.0", true, ["--public-url", "https://controller.test"], []]]);
  assert.deepEqual([...sessions], [[cookies.owner, SEED.owner.id], [cookies.human, SEED.human.id]]);
  assert.deepEqual(Object.keys(cookies), ["owner", "human"]);
  assert.ok(Object.isFrozen(cookies));
  assert.deepEqual(requests.map(({ path, cookie, input }) => [path, cookie, input?.email ?? null]), [["/api/auth/get-session", null, null],
    ["/api/auth/sign-in/email", null, SEED.owner.email], ["/api/auth/sign-in/email", null, SEED.human.email], ["/api/auth/get-session", cookies.owner, null], ["/api/auth/get-session", cookies.human, null]]);
});

test("a released session that is missing, foreign or of another kind is refused", async t => {
  const session = change => (seen, normal) => seen.cookie === null || seen.path !== "/api/auth/get-session" ? undefined : { status: 200, body: { ...normal.body, ...change } };
  for (const [fault, message] of [
    [seen => seen.path === "/api/auth/get-session" && seen.cookie === null ? { status: 200, body: { authenticated: true } } : undefined, "released controller has a session without a cookie"],
    [seen => seen.path === "/api/auth/get-session" && seen.cookie === null ? { status: 503, body: {} } : undefined, "released session check without a cookie failed"],
    [session({ authenticated: false }), "released owner session is not signed in"],
    [session({ principal: { id: SEED.owner.id, kind: "human" } }), "released owner session belongs to another account"],
    [session({ principal: { id: SEED.owner.id, kind: "owner" } }), "released human session belongs to another account"],
    [session({ authentication: { method: "password_totp", factors: 2 } }), "released owner session has another strength"],
    [session({ expiresAt: new Date(Date.now() - 1_000).toISOString() }), "released owner session has ended"],
    [session({ expiresAt: null }), "released owner session has ended"],
  ]) await assert.rejects((await released(t, fault)).run(), refused(message));
});

test("a sign-in passes only with the plain answer and one protected session cookie", async t => {
  const attempt = async change => (await released(t, (seen, normal) => seen.path === "/api/auth/sign-in/email" ? { ...normal, ...change } : undefined)).run();
  const value = "another-session-value", unusable = "released owner session cookie is unusable", single = "released owner sign-in did not set one session cookie", open = "released owner session cookie is not protected";
  for (const [change, message] of [
    [{ status: 429, body: { code: "rate_limited" } }, "released owner sign-in was refused"],
    [{ body: { authenticated: false, outcome: "challenge", method: "totp" } }, "released owner sign-in was answered differently"],
    [{ body: { authenticated: true, token: value } }, "released owner sign-in was answered differently"],
    [{ cookies: undefined }, single], [{ cookies: [`${SESSION}=; ${PROTECTED.replace("28800", "0")}`] }, single],
    [{ cookies: [cookieLine(value), cookieLine(value)] }, single], [{ cookies: [`__Secure-wtc.two_factor=${value}; ${PROTECTED}`] }, single],
    [{ cookies: [cookieLine(value), `__Secure-wtc.two_factor=${value}; ${PROTECTED}`] }, single],
    ...["Path=/", "HttpOnly", "Secure", "SameSite=Strict"].map(name => [{ cookies: [cookieLine(value, PROTECTED.replace(name, "Priority=High"))] }, open]),
    [{ cookies: [cookieLine(value, `${PROTECTED}; Domain=example.test`)] }, open],
    [{ cookies: [cookieLine("short")] }, unusable], [{ cookies: [cookieLine("a session with spaces")] }, unusable], [{ cookies: [cookieLine("x".repeat(4_097))] }, unusable],
    [{ cookies: [cookieLine(value)] }, "released sign-ins share a session"],
  ]) await assert.rejects(attempt(change), refused(message));
  // A deletion beside the session cookie is no second cookie. The sessions are then unknown here, so only the proof fails.
  let issued = 0;
  const beside = await released(t, (seen, normal) => seen.path === "/api/auth/sign-in/email"
    ? { ...normal, cookies: [cookieLine(`${value}-${issued += 1}`), `__Secure-wtc.dont_remember=; ${PROTECTED.replace("28800", "0")}`] } : undefined);
  await assert.rejects(beside.run(), refused("released owner session is not signed in"));
});

test("the candidate gives its status, then answers for the old sessions, then signs three people in and refuses three tokens", async t => {
  const { run, requests } = await candidate(t);
  assert.deepEqual(await run(), { ownerCookie: 200, humanCookie: 200, freshLogins: 3, rejectedTokens: 3 });
  const kinds = requests.map(({ path, cookie, bearer, input }) => path === "/api/auth/sign-in/email" ? `sign-in ${input.email}` : path === "/api/auth/status" ? "status" : bearer ?? (cookie.startsWith("candidate-") ? "fresh" : cookie));
  assert.deepEqual(kinds, ["status", COOKIES.owner, COOKIES.human, "invented-session-value", ...PEOPLE.flatMap(({ email }) => [`sign-in ${email}`, "fresh"]), SEED.ownerToken, SEED.agent.token, SEED.installationToken]);
  // One credential at a time, and none on the status or a sign-in.
  assert.ok(requests.every(({ path, cookie, bearer }) => path.startsWith("/api/auth/") ? cookie === null && bearer === null : (cookie === null) !== (bearer === null)));
});

test("a candidate that does not offer account sign-in gets no credential", async t => {
  const other = "candidate does not offer account sign-in", unserved = "candidate sign-in status was not served";
  for (const [reply, message] of [
    [{ status: 200, body: { mode: "better-auth", loginAvailable: false } }, other], [{ status: 200, body: { mode: "token", loginAvailable: false } }, other],
    [{ status: 200, body: { mode: "token", loginAvailable: true } }, other], [{ status: 200, body: { mode: "better-auth" } }, other],
    [{ status: 200, body: { mode: "better-auth", loginAvailable: true, setup: true } }, other], [{ status: 200, body: null }, other],
    ...[401, 404, 503].map(status => [{ status, body: { mode: "better-auth", loginAvailable: true } }, unserved]),
  ]) {
    const { run, requests } = await candidate(t, { fault: seen => seen.path === "/api/auth/status" ? reply : undefined });
    await assert.rejects(run(), refused(message));
    assert.deepEqual(requests.map(({ path, cookie, bearer }) => [path, cookie, bearer]), [["/api/auth/status", null, null]]);
  }
});

test("an old session that ended is a result of its own for each person", async t => {
  for (const [inherited, ownerCookie, humanCookie] of [[[], 401, 401], [["owner"], 200, 401], [["human"], 401, 200]]) {
    assert.deepEqual(await (await candidate(t, { inherited })).run(), { ownerCookie, humanCookie, freshLogins: 3, rejectedTokens: 3 });
  }
});

test("an old session with another identity, authority or refusal is no result", async t => {
  const at = (who, reply) => ({ fault: (seen, normal) => seen.cookie === COOKIES[who] ? reply(normal) : undefined });
  const served = (who, change) => at(who, normal => ({ status: 200, body: { ...normal.body, ...change } }));
  for (const [options, message] of [
    [served("owner", { actor: { kind: "human", accountId: SEED.human.id } }), "inherited owner session belongs to another account"],
    [served("owner", { actor: { kind: "installation", accountId: null } }), "inherited owner session belongs to another account"],
    [served("owner", { mode: "token" }), "inherited owner session belongs to another account"],
    [served("owner", { fullAuthority: true }), "inherited owner session has another authority"],
    [served("owner", { installationPermissions: INSTALLATION_PERMISSIONS.slice(1) }), "inherited owner session has other installation permissions"],
    ...WRONG_PROJECTS.map(([projects, end]) => [served("owner", { projects }), `inherited owner session has ${end}`]),
    [served("human", { installationPermissions: ["accounts:manage"] }), "inherited human session has other installation permissions"],
    [served("human", { projects: [{ projectId: "project-1", permissions: ["knowledge:read"] }] }), "inherited human session still sees a project"],
    [served("human", { projectsTruncated: true }), "inherited human session has another authority"],
    [at("owner", () => ({ status: 200, body: null })), "inherited owner session belongs to another account"],
    [at("owner", () => refusal("provider_session_unavailable")), "inherited owner session was refused differently"],
    [at("human", () => ({ status: 401, body: { code: "authentication_failed" } })), "inherited human session was refused differently"],
    ...[302, 403, 503].map(status => [at("owner", () => ({ status, body: {} })), "inherited owner session was neither served nor refused"]),
  ]) {
    const { run, requests } = await candidate(t, options);
    await assert.rejects(run(), refused(message));
    assert.ok(requests.every(({ path }) => path !== "/api/auth/sign-in/email"), "no sign-in follows a failed old session");
  }
});

/** Noon on a clock that only a test moves. The instants below are written out, so that no test repeats the module's sum. */
const NOON = Date.parse("2027-01-01T12:00:00.000Z"), MINUTE = 60_000;
const satisfied = validUntil => ({ state: "satisfied", validUntil });
/** A candidate with these fresh logins for the two old sessions. `during` runs while the request with one of them is under way. */
const withOld = (t, freshLogins, during = () => {}) => candidate(t, { fault: (seen, normal) => {
  const who = Object.keys(COOKIES).find(name => COOKIES[name] === seen.cookie);
  if (who === undefined) return undefined;
  during(who);
  return { ...normal, body: { ...normal.body, freshLogin: freshLogins[who] } };
} });
const PASSED = Object.freeze({ ownerCookie: 200, humanCookie: 200, freshLogins: 3, rejectedTokens: 3 });

test("an old session is a fresh login until ten minutes after its own sign-in", async t => {
  t.mock.method(Date, "now", () => NOON);
  for (const [owner, human, ownerFresh, humanFresh] of [
    [NOON - 5 * MINUTE, NOON - 4 * MINUTE, satisfied("2027-01-01T12:05:00.000Z"), satisfied("2027-01-01T12:06:00.000Z")],
    [NOON, NOON - 10 * MINUTE + 1, satisfied("2027-01-01T12:10:00.000Z"), satisfied("2027-01-01T12:00:00.001Z")],
    [NOON - 10 * MINUTE, NOON - 1, STALE, satisfied("2027-01-01T12:09:59.999Z")],
    [NOON - 1, NOON - 10 * MINUTE, satisfied("2027-01-01T12:09:59.999Z"), STALE],
    [NOON - 180 * MINUTE, NOON - 120 * MINUTE, STALE, STALE],
  ]) assert.deepEqual(await (await withOld(t, { owner: ownerFresh, human: humanFresh })).run(SEED, COOKIES, ENROLLED, { owner, human }), PASSED);
  // A refused session has no fresh login to compare, however recent its sign-in is.
  assert.deepEqual(await (await candidate(t, { inherited: [] })).run(SEED, COOKIES, ENROLLED, { owner: NOON, human: NOON }), { ...PASSED, ownerCookie: 401, humanCookie: 401 });
});

test("an old session with a renewed, foreign or missing deadline, or another state, is refused", async t => {
  t.mock.method(Date, "now", () => NOON);
  const recent = { owner: NOON - 5 * MINUTE, human: NOON - 4 * MINUTE }, ended = { owner: NOON - 10 * MINUTE, human: NOON - 11 * MINUTE };
  const kept = { owner: satisfied("2027-01-01T12:05:00.000Z"), human: satisfied("2027-01-01T12:06:00.000Z") }, renewed = satisfied("2027-01-01T12:10:00.000Z");
  const passed = { owner: satisfied("2027-01-01T12:00:00.000Z"), human: satisfied("2027-01-01T11:59:00.000Z") };
  for (const [who, other] of [["owner", "human"], ["human", "owner"]]) {
    const { validUntil } = kept[who], instant = Date.parse(validUntil);
    for (const [times, right, wrong] of [
      // Within the window only the one deadline is right.
      ...[renewed, kept[other], satisfied(new Date(instant + 1).toISOString()), satisfied(new Date(instant - 1).toISOString()), satisfied(validUntil.replace(".000Z", "Z")), satisfied(instant), satisfied(null),
        STALE, { state: "stale", validUntil }, { state: "exempt", validUntil: null }, { state: "unavailable", validUntil: null },
        { state: "satisfied" }, { validUntil }, { ...kept[who], renewed: true }, {}, null, undefined].map(wrong => [recent, kept, wrong]),
      // After it nothing makes the session fresh again, not even the deadline that was right.
      ...[renewed, passed[who], satisfied(null), { ...STALE, validUntil: passed[who].validUntil }, { state: "stale" }, undefined].map(wrong => [ended, { owner: STALE, human: STALE }, wrong]),
    ]) {
      const { run, requests } = await withOld(t, { ...right, [who]: wrong });
      await assert.rejects(run(SEED, COOKIES, ENROLLED, times), refused(`inherited ${who} session has another fresh login`));
      assert.ok(requests.every(({ path }) => path !== "/api/auth/sign-in/email"), "no sign-in follows a failed old session");
    }
  }
});

test("a request that spans the end of the window may find either state, and no other deadline", async t => {
  let clock = NOON;
  t.mock.method(Date, "now", () => clock);
  const right = satisfied("2027-01-01T12:00:00.002Z"), ending = NOON - 10 * MINUTE + 2, renewed = satisfied("2027-01-01T12:10:00.000Z");
  for (const [who, other] of [["owner", "human"], ["human", "owner"]]) {
    // Each request starts at noon. `moved` is how far the clock goes until the answer.
    for (const [at, moved, freshLogin, accepted] of [
      [ending, 2, right, true], [ending, 2, STALE, true], [ending, 2, renewed, false], [ending, 2, satisfied("2027-01-01T12:00:00.003Z"), false], [ending, 2, satisfied(null), false],
      [ending, 2, { ...STALE, validUntil: right.validUntil }, false],
      // The answer came before the end, so the session was still fresh.
      [ending, 1, right, true], [ending, 1, STALE, false],
      // The request started at the end, so the session was stale already.
      [NOON - 10 * MINUTE, 2, satisfied("2027-01-01T12:00:00.000Z"), false], [NOON - 10 * MINUTE, 2, STALE, true],
      // A clock that was set back proves neither state.
      [NOON - 10 * MINUTE, -1, satisfied("2027-01-01T12:00:00.000Z"), false], [NOON - 10 * MINUTE, -1, STALE, false],
    ]) {
      clock = NOON;
      const { run } = await withOld(t, { [who]: freshLogin, [other]: STALE }, asked => { if (asked === who) clock = NOON + moved; });
      const result = run(SEED, COOKIES, ENROLLED, { [who]: at, [other]: NOON - 120 * MINUTE });
      if (accepted) assert.deepEqual(await result, PASSED);
      else await assert.rejects(result, refused(`inherited ${who} session has another fresh login`));
    }
  }
});

test("a candidate that serves an invented cookie is refused", async t => {
  const at = reply => ({ fault: seen => seen.cookie === "invented-session-value" ? reply : undefined });
  await assert.rejects((await candidate(t, at({ status: 200, body: description(SEED.owner.id, true) }))).run(), refused("candidate served an invented cookie"));
  await assert.rejects((await candidate(t, at(refusal("credential_required")))).run(), refused("candidate refused an invented cookie differently"));
});

test("each new sign-in gives a new session of the right person", async t => {
  const fresh = change => ({ fault: (seen, normal) => seen.cookie?.startsWith("candidate-") ? { ...normal, body: { ...normal.body, ...change } } : undefined });
  const signIn = (person, reply) => ({ fault: (seen, normal) => seen.input?.email === person.email ? { ...normal, ...reply } : undefined });
  for (const [options, message] of [
    [signIn(SEED.owner, { status: 401, body: { code: "authentication_failed" } }), "fresh owner sign-in was refused"],
    [signIn(ENROLLED, { status: 401, body: { code: "authentication_failed" } }), "fresh enrolled sign-in was refused"],
    [signIn(SEED.human, { cookies: [cookieLine(COOKIES.human)] }), "fresh human sign-in repeated a session"],
    [signIn(SEED.human, { cookies: [cookieLine("session-that-was-never-stored")] }), "fresh human session was not served"],
    [fresh({ actor: { kind: "human", accountId: SEED.owner.id } }), "fresh human session belongs to another account"],
    ...WRONG_PROJECTS.map(([projects, end]) => [fresh({ projects }), `fresh owner session has ${end}`]),
    [fresh({ freshLogin: { state: "stale", validUntil: null } }), "fresh owner session is not a fresh login"],
    [fresh({ freshLogin: undefined }), "fresh owner session is not a fresh login"],
  ]) await assert.rejects((await candidate(t, options)).run(), refused(message));
});

test("an old token that is served, or refused for another reason, fails by its kind", async t => {
  for (const [token, kind] of [[SEED.ownerToken, "owner"], [SEED.agent.token, "agent"], [SEED.installationToken, "installation"]]) {
    const at = reply => ({ fault: seen => seen.bearer === token ? reply : undefined });
    await assert.rejects((await candidate(t, at({ status: 200, body: description(SEED.owner.id, true) }))).run(), refused(`candidate did not refuse the old ${kind} token`));
    await assert.rejects((await candidate(t, at(refusal("credential_not_accepted_here")))).run(), refused(`candidate refused the old ${kind} token differently`));
  }
});

test("an answer that is missing, too long or not JSON is a fixed failure", async t => {
  for (const [reply, message] of [[{ dropped: true }, "provider session request got no answer"], [{ status: 200, text: `"${"x".repeat(256 * 1024)}"` }, "provider session request was answered with too much"],
    [{ status: 200, text: `<p>${COOKIES.owner}</p>` }, "provider session request was answered without JSON"]]) {
    await assert.rejects((await candidate(t, { fault: () => reply })).run(), refused(message));
    await assert.rejects((await released(t, () => reply)).run(), refused(message));
  }
});

test("unusable arguments are refused before any request", async t => {
  const { url, requests, run } = await candidate(t), { run: release, served } = await released(t);
  for (const address of [undefined, "http://example.test:80", "http://127.0.0.1", "http://localhost:4321", "https://127.0.0.1:4321", `${url}/`, "http://127.0.0.1:1@example.test", "http://127.0.0.1:65536", "http://127.0.0.1:0"]) {
    await assert.rejects(checkProviderSessions(address, SEED, COOKIES, ENROLLED, HOURS_AGO), refused("provider sessions need a loopback address"));
  }
  const account = "provider sessions lack an account", separate = "provider sessions need separate accounts", cookie = "provider sessions lack a released cookie", token = "provider sessions lack a released token";
  for (const [seed, cookies, enrolled, message] of [
    [null, COOKIES, ENROLLED, account], [{ ...SEED, owner: null }, COOKIES, ENROLLED, account], [{ ...SEED, human: { ...SEED.human, password: "" } }, COOKIES, ENROLLED, account],
    [SEED, COOKIES, null, account], [SEED, COOKIES, { ...ENROLLED, id: "" }, account],
    [SEED, COOKIES, { ...ENROLLED, id: SEED.human.id }, separate], [SEED, COOKIES, { ...ENROLLED, email: SEED.owner.email }, separate],
    [SEED, null, ENROLLED, cookie], [SEED, { owner: COOKIES.owner }, ENROLLED, cookie], [SEED, { ...COOKIES, human: COOKIES.owner }, ENROLLED, cookie],
    [SEED, { ...COOKIES, human: `${COOKIES.human}\r\nX-Other: 1` }, ENROLLED, cookie], [SEED, { ...COOKIES, human: `${COOKIES.human}; other=1` }, ENROLLED, cookie],
    [{ ...SEED, ownerToken: SEED.installationToken }, COOKIES, ENROLLED, token], [{ ...SEED, agent: null }, COOKIES, ENROLLED, token],
    [{ ...SEED, agent: { ...SEED.agent, token: SEED.ownerToken } }, COOKIES, ENROLLED, token], [{ ...SEED, installationToken: `${SEED.installationToken}\n` }, COOKIES, ENROLLED, token],
  ]) await assert.rejects(run(seed, cookies, enrolled), refused(message));
  const time = refused("provider sessions lack a released sign-in time");
  await assert.rejects(checkProviderSessions(url, SEED, COOKIES, ENROLLED), time);
  for (const times of [null, {}, [HOURS_AGO.owner, HOURS_AGO.human], HOURS_AGO.owner]) await assert.rejects(run(SEED, COOKIES, ENROLLED, times), time);
  for (const who of ["owner", "human"]) {
    for (const at of [undefined, null, "", String(HOURS_AGO[who]), new Date(HOURS_AGO[who]).toISOString(), new Date(HOURS_AGO[who]), BigInt(HOURS_AGO[who]), true, NaN, Infinity, -Infinity, 0, -1,
      HOURS_AGO[who] + 0.5, Number.MAX_SAFE_INTEGER, Date.now() + 3_600_000]) await assert.rejects(run(SEED, COOKIES, ENROLLED, { ...HOURS_AGO, [who]: at }), time);
  }
  for (const [seed, message] of [[null, account], [{ owner: SEED.owner }, account], [{ owner: SEED.owner, human: { ...SEED.human, email: SEED.owner.email } }, separate]]) await assert.rejects(release(seed), refused(message));
  assert.deepEqual([requests, served], [[], []]);
});
