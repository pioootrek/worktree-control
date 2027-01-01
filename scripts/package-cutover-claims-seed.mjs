// One synthetic 0.2.0 installation with seven reservations, written by the installed release alone: human ones over its
// loopback API, agent claims over real MCP sessions, and two leases that run out in real time. The `dev` script of every
// repository ends at once, so a claim is held without a server. Failures name a fixed step.
import { createServer } from "node:net";
import { setTimeout as pause } from "node:timers/promises";
import { check, parse } from "./package-archive-compare.mjs";
import { boundedText, client, createRepository, released } from "./package-cutover-seed.mjs";

const BASELINE = "0.2.0", PROTOCOL = "2025-03-26", NAMES = Object.freeze(["A", "B", "C", "D", "E"]);
/** The shortest lease the release grants, and the longest. */
const SHORT_SECONDS = 30, LONG_SECONDS = 1_800;
/** Below the shortest lease, so a claim that is answered in time is still held. */
const REQUEST_MS = 20_000;
/** How long after its end a lease counts as expired, and the bound of that wait. */
const MARGIN_MS = 2_000, WAIT_MS = 45_000, POLL_MS = 500;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const text = (value, problem) => { check(typeof value === "string" && value !== "", problem); return value; };

/** Free loopback ports, distinct because all are held at the same time. */
async function freePorts(count) {
  const servers = Array.from({ length: count }, () => createServer());
  try {
    for (const server of servers) await new Promise((accept, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", accept); });
    return servers.map(server => server.address().port);
  } catch { throw new Error("archive: claims seed has no free loopback port"); }
  finally { await Promise.all(servers.map(server => new Promise(accept => server.close(accept)))); }
}

/**
 * Waits until the lease is over by its own `expiresAt` and a margin, on the real clock. `probe` runs between the looks,
 * so a wait inside a controller's callback ends soon after that controller, and one without a controller soon after the
 * runtime starts to close.
 */
export async function expired(expiresAt, probe = async () => {}, { now = Date.now, sleep = pause, limit = WAIT_MS } = {}) {
  const due = Date.parse(expiresAt) + MARGIN_MS, deadline = performance.now() + limit;
  check(Number.isFinite(due), "claims seed lease has no end");
  while (now() < due) {
    check(performance.now() < deadline, "claims seed lease did not expire in time");
    await sleep(Math.min(POLL_MS, Math.max(1, due - now())));
    await probe();
  }
}

/** One MCP session of the release. It answers a request with one JSON body, and a notification or the end with none. */
async function openSession(url, token) {
  let session = null, last = 0;
  const send = async (step, method, expected, body) => {
    let response, answer;
    try {
      response = await fetch(url, {
        method, redirect: "error", signal: AbortSignal.timeout(REQUEST_MS),
        headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream", ...(body === undefined ? {} : { "content-type": "application/json" }),
          ...(session === null ? {} : { "mcp-session-id": session, "mcp-protocol-version": PROTOCOL }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      answer = await boundedText(response);
    } catch { throw new Error(`archive: claims seed ${step} got no answer`); }
    check(response.status === expected, `claims seed ${step} was refused`);
    check(answer !== null, `claims seed ${step} answered too much`);
    return { answer, opened: response.headers.get("mcp-session-id") };
  };
  const request = async (step, method, params) => {
    const id = ++last, { answer, opened } = await send(step, "POST", 200, { jsonrpc: "2.0", id, method, params });
    const message = parse(answer, `claims seed ${step} returned no JSON`);
    check(message?.jsonrpc === "2.0" && message.id === id && message.error === undefined && message.result !== null && typeof message.result === "object", `claims seed ${step} failed`);
    return { result: message.result, opened };
  };
  const { result, opened } = await request("session start", "initialize", { protocolVersion: PROTOCOL, capabilities: {}, clientInfo: { name: "wtc-cutover", version: "1" } });
  check(UUID.test(opened ?? ""), "claims seed session has no identifier");
  session = opened;
  const close = () => send("session end", "DELETE", 200);
  try {
    check(result.protocolVersion === PROTOCOL && result.serverInfo?.version === BASELINE, "claims seed session is of another release or protocol");
    await send("session notice", "POST", 202, { jsonrpc: "2.0", method: "notifications/initialized" });
  } catch (error) { await close().catch(() => {}); throw error; }
  return {
    owner: `agent:mcp:${session}`, close,
    async call(step, name, input) {
      const { result: { content, isError } } = await request(step, "tools/call", { name, arguments: input });
      check(isError !== true && content?.length === 1 && content[0]?.type === "text", `claims seed ${step} failed`);
      return parse(content[0].text, `claims seed ${step} returned no JSON`);
    },
  };
}

/**
 * Claims one registration in a session of its own and closes the session, which ends the renewal and keeps the lease.
 * The release reports that the project's server did not start and holds the claim anyway. Returns when the lease ends.
 */
async function claim(mcpUrl, token, { id, directory }, name, ttlSeconds) {
  const session = await openSession(mcpUrl, token);
  let answer;
  try {
    answer = await session.call("claim", "claim_project", { projectId: id, worktreePath: directory, reason: "synthetic", idempotencyKey: `claims-${name}`, ttlSeconds });
  } catch (error) { await session.close().catch(() => {}); throw error; }
  await session.close();
  const { reservation, runtime, operationError, leaseHeld } = answer ?? {};
  check(leaseHeld === true && UUID.test(reservation?.id) && reservation.projectId === id && reservation.worktreePath === directory
    && reservation.kind === "agent" && reservation.owner === session.owner, "claims seed claim is not held as asked");
  check(typeof operationError === "string" && operationError !== "" && runtime?.phase === "failed", "claims seed claim has a server");
  // The release takes the two times one after the other.
  const end = Date.parse(reservation.expiresAt), beyond = end - Date.parse(reservation.createdAt) - ttlSeconds * 1_000;
  check(beyond >= 0 && beyond <= 1_000, "claims seed claim has another lifetime");
  check(end > Date.now(), "claims seed claim ended before its answer");
  return reservation.expiresAt;
}

/**
 * Fills the new `instance` with the installed 0.2.0 and leaves it stopped, with five registrations and seven reservations:
 * A was released once and force-released once. B is held by the human. C has an agent claim that expired and was swept by
 * the human's next one, which was released. D has an agent claim that expired after the controller had stopped, so nothing
 * released it. E has an agent claim that is still live. Returns the registrations' IDs and the three credentials, which
 * are secrets of this installation. Unit tests alone replace `wait` and `repository`.
 */
export async function seedClaims(ctx, instance, { wait = expired, repository = createRepository } = {}) {
  const directories = {};
  for (const name of NAMES) directories[name] = await repository(instance.home, name, { devExits: true });
  const cli = released(ctx, BASELINE, instance);
  const session = await cli.json("claims owner bootstrap", ["identity", "bootstrap-owner"]);
  const owner = text(session?.token, "claims seed has no owner session"), asOwner = { WORKTREE_CONTROL_OWNER_TOKEN: owner };
  const agentId = text((await cli.json("claims agent creation", ["identity", "create-agent"], asOwner))?.principal?.id, "claims seed has no agent");
  const agent = text((await cli.json("claims agent token", ["identity", "issue-agent-token", "--principal-id", agentId, "--label", "claims"], asOwner))?.token, "claims seed has no agent token");
  // The service start refuses to issue a first token, so the installation gets one while it is stopped.
  const installation = text((await cli.json("claims installation token", ["auth", "token", "generate"]))?.token, "claims seed has no installation token");

  const { registrations, unswept } = await ctx.serve(BASELINE, instance, [], async ({ url, mcpUrl }) => {
    const api = client(url, installation), ports = await freePorts(NAMES.length), registered = {};
    for (const [index, name] of NAMES.entries()) {
      const answer = await api("claims registration", "POST", "/api/projects", 201, { name: `synthetic-${name}`, repositoryPath: directories[name], port: ports[index], launchPreset: "node" });
      registered[name] = { id: text(answer?.project?.id, "claims seed has no registration"), directory: directories[name] };
    }
    const ids = Object.fromEntries(NAMES.map(name => [name, registered[name].id]));
    check(new Set(Object.values(ids)).size === NAMES.length, "claims seed registrations share an identifier");
    const reserve = async (name, action) => {
      const answer = await api(`claims ${action}`, "POST", `/api/projects/${encodeURIComponent(ids[name])}/reservation`, 200, { action, worktreePath: directories[name], reason: "synthetic" });
      check(answer?.ok === true, "claims seed reservation was not confirmed");
    };
    for (const action of ["acquire", "release", "acquire", "force-release"]) await reserve("A", action);
    await reserve("B", "acquire");

    // Any operation on a registration, a dashboard read included, releases its expired claim. The probe reads none.
    await wait(await claim(mcpUrl, installation, registered.C, "C", SHORT_SECONDS), () => api("claims probe", "GET", "/api/metrics", 200));
    await reserve("C", "acquire");
    await reserve("C", "release");

    await claim(mcpUrl, installation, registered.E, "E", LONG_SECONDS);
    // Last, and nothing touches it afterwards: the controller stops while this lease still runs.
    return { registrations: ids, unswept: await claim(mcpUrl, installation, registered.D, "D", SHORT_SECONDS) };
  }, { mcp: true });
  // No controller is left to ask. Without this look an interrupted runtime would give up on the wait, and keep its root.
  await wait(unswept, ctx.assertOpen);
  return { registrations, owner, agent, installation };
}
