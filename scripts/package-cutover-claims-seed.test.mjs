import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { safeFailure } from "./package-archive-baselines.mjs";
import { expired, seedClaims } from "./package-cutover-claims-seed.mjs";
import { withInstalledRuntime } from "./package-cutover-runtime.mjs";
import { createRepository } from "./package-cutover-seed.mjs";

const NAMES = ["A", "B", "C", "D", "E"];
/** Names a repository that no process has made: the faults below are all answered after that step. */
const unmade = async (home, name) => join(home, "repos", name);
const refusal = message => error => {
  assert.equal(error.message, `archive: ${message}`);
  assert.equal(safeFailure(error), error.message);
  return true;
};

async function privateRoot(t) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "wtc-claims-seed-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}
/** A loopback server whose listener gets the whole body, or undefined for none. */
async function listening(listener) {
  const server = createServer((request, response) => {
    let body = "";
    request.setEncoding("utf8").on("data", chunk => { body += chunk; }).on("end", () => listener(request, response, body === "" ? undefined : JSON.parse(body)));
  });
  await new Promise(accept => server.listen(0, "127.0.0.1", accept));
  return { url: `http://127.0.0.1:${server.address().port}`, close: () => new Promise(accept => { server.close(accept); server.closeAllConnections(); }) };
}

/**
 * Just enough of the released CLI, its API and its MCP endpoint for the seed. `faults` changes one answer: `command` a
 * finite command's result, `http` an API answer, `mcp` an MCP answer by method, `claim` the content of a granted claim.
 */
async function fakeRelease(t, faults = {}) {
  const root = await privateRoot(t), instance = Object.freeze({ home: join(root, "home") });
  await mkdir(instance.home, { mode: 0o700 });
  const calls = [], log = [], projects = new Map(), sessions = new Map(), leases = new Map(), waits = [];
  let serving = false;
  const answers = { "identity bootstrap-owner": { principalId: "owner", token: "owner-secret" }, "identity create-agent": { principal: { id: "agent" } },
    "identity issue-agent-token": { token: "agent-secret" }, "auth token": { token: "installation-secret" } };

  const api = (request, response, body) => {
    assert.equal(request.headers.authorization, "Bearer installation-secret");
    const fault = faults.http?.(request, body);
    if (fault) { response.writeHead(fault.status).end(fault.text); return; }
    if (request.url === "/api/metrics") { log.push("probe"); response.end("{}"); return; }
    if (request.url === "/api/projects") {
      const id = randomUUID();
      projects.set(id, { ...body, letter: body.name.at(-1) });
      response.writeHead(201).end(JSON.stringify({ project: { id } }));
      return;
    }
    const [, id] = /^\/api\/projects\/([^/]+)\/reservation$/.exec(request.url), project = projects.get(id);
    assert.deepEqual([request.method, body.worktreePath, body.reason], ["POST", project.repositoryPath, "synthetic"]);
    log.push(`${project.letter} ${body.action}`);
    response.end("{\"ok\":true}");
  };
  const mcp = (request, response, body) => {
    assert.deepEqual([request.url, request.headers.authorization, request.headers.accept], ["/mcp", "Bearer installation-secret", "application/json, text/event-stream"]);
    const session = request.headers["mcp-session-id"], method = body?.method ?? request.method;
    const fault = faults.mcp?.(method);
    if (fault) { if (method === "DELETE") sessions.delete(session); response.writeHead(fault.status, fault.headers).end(fault.text); return; }
    const reply = (result, headers) => response.writeHead(200, { "content-type": "application/json", ...headers }).end(JSON.stringify({ jsonrpc: "2.0", id: body.id, result }));
    if (method === "initialize") {
      assert.equal(session, undefined);
      const opened = randomUUID();
      sessions.set(opened, "opened");
      reply({ protocolVersion: body.params.protocolVersion, capabilities: {}, serverInfo: { name: "worktree-control", version: "0.2.0" } }, { "mcp-session-id": opened });
      return;
    }
    assert.equal(request.headers["mcp-protocol-version"], "2025-03-26");
    if (method === "DELETE") { log.push(`session end ${sessions.get(session)}`); sessions.delete(session); response.end(); return; }
    assert.ok(sessions.has(session));
    if (method === "notifications/initialized") { sessions.set(session, "ready"); response.writeHead(202).end(); return; }
    assert.deepEqual([method, sessions.get(session), body.params.name], ["tools/call", "ready", "claim_project"]);
    sessions.set(session, "claimed");
    const input = body.params.arguments, { letter, repositoryPath } = projects.get(input.projectId), now = Date.now();
    assert.deepEqual([input.worktreePath, input.reason, input.idempotencyKey], [repositoryPath, "synthetic", `claims-${letter}`]);
    log.push(`${letter} claim ${input.ttlSeconds}`);
    const granted = { leaseHeld: true, operationError: "secret", runtime: { phase: "failed" }, reservation: { id: randomUUID(), projectId: input.projectId, worktreePath: input.worktreePath,
      kind: "agent", owner: `agent:mcp:${session}`, createdAt: new Date(now).toISOString(), expiresAt: new Date(now + input.ttlSeconds * 1000).toISOString() } };
    faults.claim?.(granted);
    leases.set(letter, granted.reservation.expiresAt);
    reply({ content: [{ type: "text", text: JSON.stringify(granted) }] });
  };
  const ctx = Object.freeze({ root,
    assertOpen() { log.push("runtime look"); },
    async run(pkg, target, args, env = {}) {
      assert.deepEqual([pkg, target, serving], ["0.2.0", instance, false]);
      calls.push([args, env]);
      return faults.command?.(args) ?? { status: 0, stdout: JSON.stringify(answers[args.slice(0, 2).join(" ")]), stderr: "" };
    },
    async serve(pkg, target, extra, action, options) {
      assert.deepEqual([pkg, target, extra, options], ["0.2.0", instance, [], { mcp: true }]);
      const [http, rpc] = [await listening(api), await listening(mcp)];
      serving = true;
      try { return await action({ url: http.url, mcpUrl: `${rpc.url}/mcp` }); }
      finally { serving = false; log.push("stop"); await http.close(); await rpc.close(); }
    } });
  /** In place of the real wait: it says what was waited for, and looks once as the real one does. */
  const wait = async (expiresAt, probe = async () => {}) => { waits.push([expiresAt, serving]); log.push("wait"); await probe(); };
  return { ctx, instance, wait, calls, log, projects, sessions, leases, waits };
}

test("the seed leaves released, swept, expired and live reservations in this order", async t => {
  const { ctx, instance, wait, calls, log, projects, sessions, leases, waits } = await fakeRelease(t);
  const result = await seedClaims(ctx, instance, { wait });
  assert.deepEqual(result, { registrations: Object.fromEntries([...projects].map(([id, { letter }]) => [letter, id])), owner: "owner-secret", agent: "agent-secret", installation: "installation-secret" });
  assert.deepEqual(Object.keys(result.registrations), NAMES);
  assert.deepEqual(log, ["A acquire", "A release", "A acquire", "A force-release", "B acquire",
    "C claim 30", "session end claimed", "wait", "probe", "C acquire", "C release", "E claim 1800", "session end claimed", "D claim 30", "session end claimed", "stop", "wait", "runtime look"]);
  // The first wait has a controller to ask, the second only the runtime. Each is for the lease the release itself named.
  assert.deepEqual(waits, [[leases.get("C"), true], [leases.get("D"), false]]);
  assert.equal(sessions.size, 0);

  const registered = [...projects.values()], ports = registered.map(({ port }) => port);
  assert.equal(new Set(ports).size, NAMES.length);
  assert.ok(ports.every(port => Number.isInteger(port) && port >= 1024));
  assert.deepEqual(registered.map(({ repositoryPath, launchPreset }) => [repositoryPath, launchPreset]), NAMES.map(name => [join(instance.home, "repos", name), "node"]));

  const asOwner = { WORKTREE_CONTROL_OWNER_TOKEN: "owner-secret" };
  assert.deepEqual(calls, [[["identity", "bootstrap-owner"], {}], [["identity", "create-agent"], asOwner],
    [["identity", "issue-agent-token", "--principal-id", "agent", "--label", "claims"], asOwner], [["auth", "token", "generate"], {}]]);
});

test("only the dev script of a repository can be one that ends at once", async t => {
  const home = await privateRoot(t);
  const scripts = async directory => JSON.parse(await readFile(join(directory, "package.json"), "utf8")).scripts;
  const waiting = await scripts(await createRepository(home, "waiting")), ending = await scripts(await createRepository(home, "ending", { devExits: true }));
  assert.deepEqual([waiting.dev, ending.dev], ["node wait.mjs", "node ok.mjs"]);
  assert.deepEqual({ ...ending, dev: waiting.dev }, waiting);
});

test("a seed that is refused or granted anything else fails with fixed text", async t => {
  const on = (wanted, fault) => method => method === wanted ? fault : null;
  const failed = { status: 200, text: "{\"jsonrpc\":\"2.0\",\"id\":2,\"error\":{\"code\":-32000,\"message\":\"secret\"}}" };
  const refusedTool = { status: 200, text: "{\"jsonrpc\":\"2.0\",\"id\":2,\"result\":{\"isError\":true,\"content\":[{\"type\":\"text\",\"text\":\"secret\"}]}}" };
  const opened = { "mcp-session-id": randomUUID() };
  const cases = [
    [{ command: args => args[1] === "create-agent" ? { status: 1, stdout: "", stderr: "secret" } : null }, "hop seed claims agent creation failed"],
    [{ command: args => args[0] === "auth" ? { status: 0, stdout: "{}", stderr: "" } : null }, "claims seed has no installation token"],
    [{ http: request => request.url === "/api/projects" ? { status: 400, text: "secret" } : null }, "hop seed claims registration was refused"],
    [{ http: request => request.url === "/api/projects" ? { status: 201, text: "{\"project\":{\"id\":\"same\"}}" } : null }, "claims seed registrations share an identifier"],
    [{ http: (_, body) => body?.action === "force-release" ? { status: 409, text: "secret" } : null }, "hop seed claims force-release was refused"],
    [{ http: (_, body) => body?.action === "acquire" ? { status: 200, text: "{}" } : null }, "claims seed reservation was not confirmed"],
    [{ mcp: on("initialize", { status: 401, text: "secret" }) }, "claims seed session start was refused"],
    [{ mcp: on("initialize", { status: 302, headers: { location: "/mcp" }, text: "" }) }, "claims seed session start got no answer"],
    [{ mcp: on("initialize", { status: 200, text: "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{}}" }) }, "claims seed session has no identifier"],
    [{ mcp: on("initialize", { status: 200, headers: opened, text: "{\"jsonrpc\":\"2.0\",\"id\":1,\"result\":{\"protocolVersion\":\"2025-03-26\",\"serverInfo\":{\"version\":\"0.1.1\"}}}" }) }, "claims seed session is of another release or protocol"],
    [{ mcp: on("notifications/initialized", { status: 404, text: "secret" }) }, "claims seed session notice was refused"],
    [{ mcp: on("tools/call", { status: 200, text: "secret" }) }, "claims seed claim returned no JSON"],
    [{ mcp: on("tools/call", { ...failed, text: failed.text.replace("\"id\":2", "\"id\":9") }) }, "claims seed claim failed"],
    [{ mcp: on("tools/call", failed) }, "claims seed claim failed"],
    [{ mcp: on("tools/call", refusedTool) }, "claims seed claim failed"],
    [{ mcp: on("tools/call", { status: 200, text: " ".repeat(4 * 1024 * 1024 + 1) }) }, "claims seed claim answered too much"],
    [{ mcp: on("DELETE", { status: 404, text: "secret" }) }, "claims seed session end was refused"],
    [{ claim: value => { value.leaseHeld = false; } }, "claims seed claim is not held as asked"],
    [{ claim: value => { value.reservation.owner = `agent:mcp:${randomUUID()}`; } }, "claims seed claim is not held as asked"],
    [{ claim: value => { value.reservation.kind = "human"; } }, "claims seed claim is not held as asked"],
    [{ claim: value => { value.operationError = null; value.runtime.phase = "running"; } }, "claims seed claim has a server"],
    [{ claim: value => { value.reservation.expiresAt = null; } }, "claims seed claim has another lifetime"],
    [{ claim: value => { value.reservation.expiresAt = new Date(Date.parse(value.reservation.createdAt) + 60_000).toISOString(); } }, "claims seed claim has another lifetime"],
    [{ claim: ({ reservation }) => { for (const key of ["createdAt", "expiresAt"]) reservation[key] = new Date(Date.parse(reservation[key]) - 31_000).toISOString(); } }, "claims seed claim ended before its answer"],
  ];
  for (const [faults, message] of cases) {
    const { ctx, instance, wait } = await fakeRelease(t, faults);
    await assert.rejects(seedClaims(ctx, instance, { wait, repository: unmade }), refusal(message));
  }
});

test("a failed claim still ends its session", async t => {
  const { ctx, instance, wait, log, sessions } = await fakeRelease(t, { mcp: method => method === "tools/call" ? { status: 500, text: "secret" } : null });
  await assert.rejects(seedClaims(ctx, instance, { wait, repository: unmade }), refusal("claims seed claim was refused"));
  assert.deepEqual([log.slice(-2), sessions.size], [["session end ready", "stop"], 0]);
});

test("an interruption while no controller runs ends the last wait, and the runtime confirms its cleanup", { skip: process.platform !== "linux" }, async t => {
  const { ctx, instance, wait, log } = await fakeRelease(t), candidate = join(ctx.root, "candidate"), ticks = [];
  await mkdir(join(candidate, "dist", "cli"), { recursive: true });
  await writeFile(join(candidate, "package.json"), "{\"name\":\"worktree-control\"}");
  await writeFile(join(candidate, "dist", "cli", "index.js"), "");
  // The lease still has half a minute. The signal comes during the first tick, and a second one would never end.
  // Emitted, not sent: only the runtime's own listener hears it.
  const sleep = milliseconds => {
    ticks.push(milliseconds);
    if (ticks.length > 1) return new Promise(() => {});
    process.emit("SIGHUP");
    return Promise.resolve();
  };
  const offline = (expiresAt, probe) => log.includes("stop") ? expired(expiresAt, probe, { sleep }) : wait(expiresAt, probe);
  let failure = null;
  const call = withInstalledRuntime({ root: ctx.root, packages: { candidate } }, async ({ assertOpen }) => {
    try { await seedClaims({ ...ctx, assertOpen }, instance, { wait: offline, repository: unmade }); } catch (error) { failure = error; throw error; }
  });
  // An unconfirmed cleanup, which keeps the private root, would have another message.
  await assert.rejects(call, refusal("interrupted"));
  refusal("runtime is closing")(failure);
  assert.deepEqual(ticks, [500]);
});

test("a wait ends two seconds after the lease and never before", async () => {
  const end = Date.parse("2026-01-02T03:04:05.000Z"), lease = new Date(end).toISOString();
  let now = end - 1_000, probes = 0;
  const clock = { now: () => now, sleep: async milliseconds => { assert.ok(milliseconds > 0); now += milliseconds; } };
  await expired(lease, async () => { probes += 1; }, clock);
  assert.deepEqual([now, probes], [end + 2_000, 6]);
  // A lease that is over already needs no look.
  await expired(lease, async () => { assert.fail(); }, clock);
});

test("a wait is bounded and ends with the controller it waits beside", async () => {
  const lease = new Date(Date.now() + 60_000).toISOString(), sleep = async () => {};
  await assert.rejects(expired(lease, undefined, { sleep, limit: 0 }), refusal("claims seed lease did not expire in time"));
  await assert.rejects(expired(lease, async () => { throw new Error("archive: hop seed claims probe got no answer"); }, { sleep }), refusal("hop seed claims probe got no answer"));
  await assert.rejects(expired(undefined), refusal("claims seed lease has no end"));
});
