// test-tier: heavy (network listeners, durable SQLite stores)
import { createServer, request as httpRequest, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeEventFrame, type EventFrame } from "@/shared/contracts/event-operations";
import { authenticationAdminHandler } from "../authentication-admin";
import { AuthenticationRequestBudget } from "../bootstrap/authentication-request-budget";
import { EventHub, projectMutationChange } from "../bootstrap/event-hub";
import { buildOperationsRuntime, type ConfiguredProjectMutationOptions } from "../bootstrap/operations-runtime";
import { createControllerServer } from "../http-server";
import { AuthenticationService } from "../modules/authentication";
import { hash, iso, NOW, token } from "../modules/operations/adapters/credential-verifier-fixture";
import { knowledgeFixture, type GrantRows, type Mode } from "../modules/operations/knowledge-writes-fixture";
import { createOperationsHttp, OPERATIONS_HTTP_LIMITS } from "./operations-http";
import { storedCredentials } from "../../../tests/support/stored-state";

/**
 * `POST /api/operations/events.subscribe` (D3-8b) as a caller sees it: the
 * controller server, the real composition, hub and SQLite store with its real
 * admission gate. The stream's own parts have their suites beside them.
 */
const cleanups: (() => unknown)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

const ROUTE = "/api/operations/events.subscribe";
const ORIGIN = "https://controller.test";
const COOKIE = { Host: "controller.test", Origin: ORIGIN, Cookie: "__Secure-wtc.session_token=synthetic" };
const bearer = (secret: string) => ({ Authorization: `Bearer ${secret}` });
const grants: GrantRows = {
  insert: (database, account, role, projectId) => database.prepare(
    "INSERT INTO account_grants(account_id,role,scope_kind,project_id,granted_at) VALUES(?,?,'project',?,?)").run(account, role, projectId, iso(NOW)),
  remove: (database, account) => { database.prepare("DELETE FROM account_grants WHERE account_id=?").run(account); },
};

/** `project-a` has two registrations. The agent and the human each read `project-a` alone. */
async function world(mode: Mode, limits: ConstructorParameters<typeof EventHub>[0] = {}) {
  const f = await knowledgeFixture(mode, { grants, humans: true });
  cleanups.push(() => f.cleanup());
  await f.admitted(() => {
    for (const [id, port] of [["registration-a", 41_000], ["registration-b", 41_001]] as const) {
      f.store.projectCreationWriter().attach("project-a", {
        id, name: id, repositoryPath: `/synthetic/${id}`, selectedWorktreePath: `/synthetic/${id}`, port,
        launchPreset: "node", godotWeb: null, executable: "/usr/bin/node", args: ["server.js"],
      }, "fixture", iso(NOW));
    }
  });
  await f.agent("agent", [["reader", "project-a"]]);
  const { session } = await f.human("human", [["reader", "project-a"]]);
  const hub = new EventHub({ windowMs: 5, ...limits });
  const state = { maintenance: false };
  const base = f.runtimeOptions();
  const requestBudget = new AuthenticationRequestBudget(16, 4);
  const built = buildOperationsRuntime({
    ...base, events: hub, requestBudget,
    provider: base.provider && { ...base.provider, resolveRequest: () => ({ result: Promise.resolve({ session, principalId: "human" }), settled: Promise.resolve() }) },
    eligibility: { ...base.eligibility, controllerEligible: () => !state.maintenance && base.eligibility.controllerEligible() },
    projectMutations: {
      acquireRegistration: async () => ({ release() { /* Nothing else holds it. */ } }), registrationSettled: () => true, registrationDetached: () => undefined,
      changed: (projectId: string | null, registrationId: string | null, operationId: string) => { hub.publish(projectMutationChange(projectId, registrationId, operationId)); },
    } as unknown as ConfiguredProjectMutationOptions,
  });
  if (!built.supported) throw new Error("expected a supported mode");
  const mint = vi.fn(built.mint);
  const runtime = { ...built, mint };
  const controller = createControllerServer({
    webRoot: f.root, operations: runtime,
    operationsCookieBoundary: { origin: ORIGIN, cookieBytes: 8_192 },
  });
  await new Promise<void>(resolve => { controller.server.listen(0, "127.0.0.1", resolve); });
  cleanups.push(async () => { hub.close(); controller.server.closeAllConnections(); await controller.close(); });
  const port = (controller.server.address() as AddressInfo).port;
  const credentials = { open: {}, installation: bearer(f.installationSecret), agent: bearer(f.agents.get("agent")!), cookie: COOKIE };
  const visible = () => { hub.publish({ kinds: ["runtime"], registrationIds: ["registration-a"] }); };
  return { f, session, hub, state, requestBudget, runtime, mint, controller, port, credentials, visible };
}
type World = Awaited<ReturnType<typeof world>>;

/** One request; a stream's frames are decoded as they come, every other answer is read as JSON. */
async function send(port: number, path: string, headers: Record<string, string>, body = "{}", method = "POST") {
  const client = httpRequest({ host: "127.0.0.1", port, path, method, headers: { "Content-Type": "application/json", ...headers }, agent: false });
  const response = await new Promise<IncomingMessage>((resolve, reject) => { client.once("response", resolve); client.once("error", reject); client.end(body); });
  client.on("error", () => undefined); response.on("error", () => undefined);
  const received = { text: "" };
  response.setEncoding("utf8");
  response.on("data", (chunk: string) => { received.text += chunk; });
  const ended = new Promise<void>(resolve => { response.once("close", resolve); });
  const frames = (): EventFrame[] => received.text.split("\n\n").slice(0, -1).map(frame => {
    const [, type, data] = /^event: (.+)\ndata: (.+)$/.exec(frame)!;
    return decodeEventFrame(type, data);
  });
  return { status: response.statusCode, headers: response.headers, response, client, received, ended, frames, json: async () => { await ended; return JSON.parse(received.text) as unknown; } };
}

/** A stream past its `ready` frame. */
async function subscribe(port: number, headers: Record<string, string>) {
  const stream = await send(port, ROUTE, headers);
  if (stream.status !== 200) throw new Error(`refused: ${JSON.stringify(await stream.json())}`);
  await vi.waitFor(() => { expect(stream.frames()).toMatchObject([{ type: "ready" }]); });
  return stream;
}
const RUNTIME_A = { type: "changed", kinds: ["runtime"], registrationIds: ["registration-a"], all: false };

describe("events.subscribe: callers", () => {
  it.each<[Mode, keyof World["credentials"]]>([["open", "open"], ["token", "installation"], ["better-auth", "cookie"], ["better-auth", "agent"]])(
    "%s mode serves the %s caller on the one route", async (mode, caller) => {
      const w = await world(mode);
      const stream = await subscribe(w.port, w.credentials[caller]);
      expect(stream.headers).toMatchObject({ "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform" });
      // One name the caller can read, one that nobody can: only the first is told.
      w.hub.publish({ kinds: ["tests"], registrationIds: ["registration-unknown"] });
      w.visible();
      await vi.waitFor(() => { expect(stream.frames().slice(1)).toEqual([RUNTIME_A]); });
    });

  it("refuses a caller without access, input and a coordination session with the ordinary envelope, the last before any mint", async () => {
    const w = await world("better-auth");
    const error = async (reply: Awaited<ReturnType<typeof send>>) => [reply.status, await reply.json()];
    expect(await error(await send(w.port, ROUTE, {}))).toMatchObject([401, { error: { category: "unauthenticated" } }]);
    expect(await error(await send(w.port, ROUTE, w.credentials.agent, '{"projectId":"project-a"}'))).toMatchObject([400, { error: { reason: "invalid_events_input" } }]);
    expect(await error(await send(w.port, ROUTE, w.credentials.agent, "", "GET"))).toMatchObject([400, { error: { reason: "method_not_allowed" } }]);
    await w.f.revoke("agent");
    expect(await error(await send(w.port, ROUTE, w.credentials.agent))).toMatchObject([403, { error: { reason: "permission_denied" } }]);
    w.mint.mockClear();
    expect(await error(await send(w.port, ROUTE, { ...w.credentials.cookie, "Coordination-Session": "synthetic" })))
      .toMatchObject([401, { error: { category: "unauthenticated", reason: "invalid_coordination_presentation" } }]);
    expect(w.mint).not.toHaveBeenCalled();
    expect(w.hub.streams).toBe(0);
  });

  it("bounds the streams of one account and gives the slot back when one ends", async () => {
    const w = await world("better-auth", { streamsPerAccount: 1 });
    const first = await subscribe(w.port, w.credentials.agent);
    const second = await send(w.port, ROUTE, w.credentials.agent);
    expect([second.status, await second.json()]).toMatchObject([503, { error: { category: "busy", reason: "too_many_streams", retry: "retry" } }]);
    // Another account has its own share.
    await subscribe(w.port, w.credentials.cookie);
    first.client.destroy();
    await vi.waitFor(() => { expect(w.hub.streams).toBe(1); });
    await subscribe(w.port, w.credentials.agent);
  });
});

describe("events.subscribe: access is decided again for every frame", () => {
  it.each<[string, Mode, keyof World["credentials"], (w: World) => Promise<unknown>]>([
    ["a revoked agent token", "better-auth", "agent", w => w.f.admitted(() => storedCredentials(w.f.store).revokeCredential(w.f.agents.get("agent")!.slice(4, 40), iso(NOW), "fixture"))],
    ["a rotated installation token", "token", "installation", w => w.f.admitted(() => new AuthenticationService(w.f.store).rotateToken("fixture"))],
    ["an ended cookie session", "better-auth", "cookie", async w => w.f.provider.store.sessions.delete(w.session.sessionId)],
    ["the agent's removed grant", "better-auth", "agent", w => w.f.revoke("agent")],
    ["the account's removed grant", "better-auth", "cookie", w => w.f.revoke("human")],
    ["maintenance", "open", "open", async w => { w.state.maintenance = true; }],
  ])("writes not one more byte after %s and ends", async (_name, mode, caller, lose) => {
    const w = await world(mode);
    const stream = await subscribe(w.port, w.credentials[caller]);
    const before = stream.received.text;
    await lose(w);
    w.visible();
    w.hub.publish({ kinds: ["controller"] });
    await stream.ended;
    expect(stream.received.text).toBe(before);
    expect([stream.response.complete, w.hub.streams]).toEqual([true, 0]);
  });

  it.each(["a change", "the heartbeat"])("ends at the token's expiry with %s and writes nothing from that instant on", async next => {
    const w = await world("better-auth", { heartbeatMs: next === "a change" ? 60_000 : 1_000 });
    const secret = token("wts"), id = secret.slice(4, 40), expiresAt = NOW + 60_000;
    await w.f.admitted(() => {
      w.f.store.savePrincipal({ id: "expiring", kind: "agent", status: "active" }, "fixture");
      storedCredentials(w.f.store).saveCredential({ id, principalId: "expiring", kind: "agent_token", label: "fixture", tokenPrefix: `wts_${id}`, verifierHash: hash(secret),
        status: "active", expiresAt: iso(expiresAt), createdAt: iso(NOW), revokedAt: null, lastUsedAt: null }, "fixture");
    });
    await w.f.grant("expiring", "reader", "project-a");
    const stream = await subscribe(w.port, bearer(secret));
    w.f.clock.now = expiresAt - 1;
    w.visible();
    await vi.waitFor(() => { expect(stream.frames().slice(1)).toEqual([RUNTIME_A]); });
    const before = stream.received.text;
    w.f.clock.now = expiresAt;
    if (next === "a change") w.visible();
    await stream.ended;
    expect(stream.received.text).toBe(before);
    expect([stream.response.complete, w.hub.streams]).toEqual([true, 0]);
  });

  it("follows a moved registration: the project that lost it is told without its name and learns nothing more of it", async () => {
    const w = await world("better-auth");
    await w.f.agent("receiver", [["reader", "project-b"]]);
    const source = await subscribe(w.port, w.credentials.agent), destination = await subscribe(w.port, bearer(w.f.agents.get("receiver")!));
    const operator = await w.runtime.mintOffline(() => true, {});
    if (!operator.ok) throw new Error("expected the offline operator");
    const mappingVersion = await w.f.admitted(() => w.f.store.projectDirectoryReader().registration("registration-a" as never)!.mappingVersion);
    const moved = await w.f.release(w.runtime.runner, w.runtime.registry.get("registration.move")!, operator.context,
      { registrationId: "registration-a", expectedMappingVersion: mappingVersion, destinationProjectId: "project-b" });
    expect(moved.result).toEqual({ status: "committed" });
    const registry = { type: "changed", kinds: ["topology"], registrationIds: [], all: true };
    const arrived = { ...registry, kinds: ["topology", "metadata"], registrationIds: ["registration-a"], all: false };
    await vi.waitFor(() => { expect([source.frames().slice(1), destination.frames().slice(1)]).toEqual([[registry], [arrived, registry]]); });

    w.hub.publish({ kinds: ["runtime"], registrationIds: ["registration-a", "registration-b"] });
    await vi.waitFor(() => {
      expect(source.frames().slice(2)).toEqual([{ ...RUNTIME_A, registrationIds: ["registration-b"] }]);
      expect(destination.frames().slice(3)).toEqual([RUNTIME_A]);
    });
    expect(source.received.text).not.toContain("registration-a");
  });

  it("ends every stream when the policy changes, and keeps them when only the next start's mode does", async () => {
    const w = await world("token");
    const authentication = await w.f.admitted(() => new AuthenticationService(w.f.store));
    const admin = authenticationAdminHandler({ authentication, closeMcpSessions: async () => undefined, disconnectEvents: () => { w.hub.disconnectAll(); } });
    const stream = await subscribe(w.port, w.credentials.installation);
    await w.f.store.admission.run(() => admin({ command: "mode set", value: "open" }));
    w.visible();
    await vi.waitFor(() => { expect(stream.frames().slice(1)).toEqual([RUNTIME_A]); });
    await w.f.store.admission.run(() => admin({ command: "token rotate" }));
    await stream.ended;
    expect([stream.frames(), stream.response.complete, w.hub.streams]).toMatchObject([[{ type: "ready" }, RUNTIME_A], true, 0]);
  });
});

describe("events.subscribe: what an open stream holds", () => {
  it("gives the browser's slot back once it is open", async () => {
    const w = await world("better-auth");
    await subscribe(w.port, w.credentials.cookie);
    await vi.waitFor(() => { expect(w.requestBudget.active).toBe(0); });
    expect(w.hub.streams).toBe(1);
  });

  /** The same runtime behind an adapter with its own limits. */
  async function adapterOf(w: World, limits: { deadlineMs?: number; maxInFlight?: number }, runtime: Parameters<typeof createOperationsHttp>[0]["runtime"] = w.runtime) {
    const adapter = createOperationsHttp({ runtime, listener: "api", limits });
    const server = createServer((request, response) => { void adapter.handle(request, response); });
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
    cleanups.push(async () => { adapter.stop(); server.closeAllConnections(); await new Promise<void>(resolve => { server.close(() => { resolve(); }); }); });
    return { adapter, port: (server.address() as AddressInfo).port };
  }

  it("holds neither the listener's request slot nor the request's deadline", async () => {
    const w = await world("open");
    const { port } = await adapterOf(w, { maxInFlight: 1, deadlineMs: 500 });
    const stream = await subscribe(port, {});
    await vi.waitFor(async () => { expect((await send(port, "/api/operations/session.describe", {})).status).toBe(200); });
    await new Promise(resolve => setTimeout(resolve, 700));
    w.visible();
    await vi.waitFor(() => { expect(stream.frames().slice(1)).toEqual([RUNTIME_A]); });
  });

  it("is still awaited by drain, until it released everything", async () => {
    const w = await world("open");
    let settle!: () => void;
    const settled = new Promise<void>(resolve => { settle = resolve; });
    const { runner } = w.runtime;
    const { adapter, port } = await adapterOf(w, {}, { ...w.runtime, runner: {
      readRelease: runner.readRelease.bind(runner), queryRelease: runner.queryRelease.bind(runner), mutationRelease: runner.mutationRelease.bind(runner), waitRelease: runner.waitRelease.bind(runner),
      streamRelease: async (...args) => { const result = await runner.streamRelease(...args); await settled; return result; },
    } });
    await subscribe(port, {});
    adapter.stop();
    let drained = false;
    const drain = adapter.drain().then(() => { drained = true; });
    await vi.waitFor(() => { expect(w.hub.streams).toBe(0); });
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(drained).toBe(false);
    settle();
    await drain;
  });

  it("releases everything when the client leaves", async () => {
    const w = await world("open");
    const stream = await subscribe(w.port, {});
    stream.client.destroy();
    await vi.waitFor(() => { expect(w.hub.streams).toBe(0); });
  });

  it("ends with the listener, whose close does not wait for a client", async () => {
    const w = await world("open");
    const streams = await Promise.all([subscribe(w.port, {}), subscribe(w.port, {})]);
    await w.controller.close();
    await Promise.all(streams.map(stream => stream.ended));
    expect(streams.map(stream => [stream.frames().length, stream.response.complete])).toEqual([[1, true], [1, true]]);
    expect(w.hub.streams).toBe(0);
  });
});

describe("events.subscribe: the admission queue", () => {
  it("takes one place for all streams together, so an ordinary read is admitted beside a change for 32 of them", async () => {
    const count = OPERATIONS_HTTP_LIMITS.maxInFlight;
    const w = await world("open", { streams: count, streamsPerInstallation: count });
    const streams: Awaited<ReturnType<typeof subscribe>>[] = [];
    for (let index = 0; index < count; index++) streams.push(await subscribe(w.port, {}));

    let entered!: () => void, release!: () => void;
    const borrowed = new Promise<void>(resolve => { entered = resolve; }), held = new Promise<void>(resolve => { release = resolve; });
    const borrow = w.f.store.authenticationProviderStorage().borrow(async () => { entered(); await held; });
    await borrowed;
    try {
      w.visible();
      await vi.waitFor(() => { expect(w.f.store.admissionSnapshot().queuedCore).toBe(1); });
      // Every window of 5 ms has passed: all 32 streams have the change, one of them asks for admission.
      await new Promise(resolve => setTimeout(resolve, 100));
      expect(w.f.store.admissionSnapshot().queuedCore).toBe(1);
      const read = send(w.port, "/api/operations/session.describe", {});
      await vi.waitFor(() => { expect(w.f.store.admissionSnapshot().queuedCore).toBe(2); });
      expect(streams.map(stream => stream.frames().length)).toEqual(streams.map(() => 1));
      release();
      expect((await read).status).toBe(200);
    } finally { release(); await borrow; }
    await vi.waitFor(() => { for (const stream of streams) expect(stream.frames().slice(1)).toEqual([RUNTIME_A]); });
    expect(w.hub.streams).toBe(count);
  });
});
