// test-tier: heavy (network listeners)
import { EventEmitter } from "node:events";
import { createServer, request as httpRequest, type ClientRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import { decodeEventFrame, type EventFrame } from "@/shared/contracts/event-operations";
import { EventHub } from "../bootstrap/event-hub";
import { createEventsSubscribe, OperationError, OperationRegistry, OperationRunner, type OperationObserver } from "../modules/operations";
import { A, createWorld, P, presented } from "../modules/operations/operations-fixture";
import { EVENTS_END_GRACE_MS, openOperationsEvents, type OperationsEventsOpening } from "./operations-events-http";

/** The SSE adapter (D3-8b) over the real operation, runner and hub. */
const project = P("project-a");
const cleanups: (() => Promise<void> | void)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const clean of cleanups.splice(0).reverse()) await clean();
});

function world(limits: ConstructorParameters<typeof EventHub>[0] = {}) {
  const fixture = createWorld();
  fixture.resolver.addProject(project).put({ kind: "registration", id: "reg-a" }, project);
  const reader = A("reader");
  fixture.grants.account(reader, "human").grant({ accountId: reader, role: "reader", scope: { kind: "project", projectId: project } });
  fixture.verifier.register("cookie", "provider_session", "provider-reader", { kind: "human", accountId: reader }, { evidence: { authenticatedAt: fixture.clock.now - 1_000 } });
  const context = fixture.boundary("better-auth", "api").mint(presented({ providerSession: { secret: "cookie" }, browserHeaders: true }));
  const hub = new EventHub({ windowMs: 5, ...limits });
  cleanups.push(() => { hub.close(); });
  const operation = new OperationRegistry().register(createEventsSubscribe({ source: hub, resolver: fixture.resolver }));
  const failures: Parameters<OperationObserver["streamDisposalFailed"]>[0][] = [];
  const runner = new OperationRunner({ ...fixture.runtime(), observer: { streamDisposalFailed: event => { failures.push(event); } } });
  const policy = { eligible: true };
  const abort = new AbortController();
  /** Opens the stream on `response`, as the operations listener will. */
  const open = (response: ServerResponse) => openOperationsEvents({
    runner, operation, context, body: {}, response, eligible: () => policy.eligible, deadline: fixture.clock.now + 10_000, signal: abort.signal,
    refuse: error => { response.writeHead(error.status, { "Content-Type": "application/json" }); response.end(JSON.stringify({ error })); },
  });
  const revoke = () => { fixture.verifier.revoke("provider_session", "provider-reader"); };
  return { fixture, reader, hub, policy, abort, failures, open, revoke };
}

/** A real listener; `opening` is the server side of the last request. */
async function serve(state: ReturnType<typeof world>) {
  let resolveOpening!: (opening: OperationsEventsOpening) => void;
  const opening = new Promise<OperationsEventsOpening>(resolve => { resolveOpening = resolve; });
  const server = createServer((_request, response) => { void state.open(response).then(resolveOpening); });
  await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
  cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
  let client!: ClientRequest;
  const response = await new Promise<IncomingMessage>((resolve, reject) => {
    client = httpRequest({ port: (server.address() as AddressInfo).port, host: "127.0.0.1", method: "POST" }, resolve);
    client.once("error", reject);
    client.end();
  });
  client.on("error", () => undefined);
  response.on("error", () => undefined);
  const frames: EventFrame[] = [];
  let text = "";
  response.setEncoding("utf8");
  response.on("data", (chunk: string) => {
    text += chunk;
    for (let end = text.indexOf("\n\n"); end >= 0; end = text.indexOf("\n\n")) {
      const [, type, data] = /^event: (.+)\ndata: (.+)$/.exec(text.slice(0, end))!;
      frames.push(decodeEventFrame(type, data));
      text = text.slice(end + 2);
    }
  });
  const ended = new Promise<void>(resolve => { response.once("close", resolve); });
  const closed = async () => {
    const result = await opening;
    if (result.status !== "opened") throw new Error(result.status);
    await result.closed;
  };
  return { response, client, frames, ended, opening, closed, rest: () => text };
}
const types = (frames: EventFrame[]) => frames.map(frame => frame.type);

/** A response double that records writes; `write` answers what the test says. */
function double(write: (text: string) => boolean) {
  const response = Object.assign(new EventEmitter(), {
    headersSent: false, destroyed: false, writableEnded: false, writableFinished: false, ends: 0,
    writeHead(): void { response.headersSent = true; },
    write,
    end(): void { response.writableEnded = true; response.ends++; },
    destroy(): void { response.destroyed = true; response.emit("close"); },
  });
  return response;
}
const asResponse = (response: ReturnType<typeof double>) => response as unknown as ServerResponse;

describe("event stream over HTTP", () => {
  it("answers an event stream with decodable frames and ends normally at its lifetime", async () => {
    const state = world({ lifetimeMs: 150, heartbeatMs: 60 });
    const stream = await serve(state);
    expect(stream.response.statusCode).toBe(200);
    expect(stream.response.headers).toMatchObject({
      "content-type": "text/event-stream; charset=utf-8", "cache-control": "no-store, no-transform", "x-accel-buffering": "no", "x-content-type-options": "nosniff",
    });
    state.hub.publish({ kinds: ["runtime"], registrationIds: ["reg-a", "reg-hidden"] });
    await stream.ended;
    await stream.closed();
    expect(types(stream.frames)[0]).toBe("ready");
    expect(stream.frames).toContainEqual({ type: "changed", kinds: ["runtime"], registrationIds: ["reg-a"], all: false });
    expect(types(stream.frames)).toContain("heartbeat");
    expect(stream.rest()).toBe("");
    expect([stream.response.complete, state.hub.streams, state.failures]).toEqual([true, 0, []]);
  });

  it("refuses with the ordinary JSON envelope and status before the stream opens", async () => {
    const state = world();
    state.fixture.grants.revokeAll(state.reader);
    const openings: OperationsEventsOpening[] = [];
    const server = createServer((_request, response) => { void state.open(response).then(opening => { openings.push(opening); }); });
    await new Promise<void>(resolve => { server.listen(0, "127.0.0.1", resolve); });
    cleanups.push(() => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => { resolve(); }); }));
    const response = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}/`, { method: "POST" });
    const body = await response.text();
    expect([response.status, response.headers.get("content-type")]).toEqual([403, "application/json"]);
    expect(JSON.parse(body)).toMatchObject({ error: { category: "forbidden", reason: "permission_denied" } });
    expect([openings, state.hub.streams]).toEqual([[{ status: "committed" }], 0]);
  });

  it("releases everything when the client closes", async () => {
    const state = world();
    const stream = await serve(state);
    await stream.opening;
    expect(state.hub.streams).toBe(1);
    stream.client.destroy();
    await stream.closed();
    expect([state.hub.streams, state.failures]).toEqual([0, []]);
  });

  it.each<[string, (state: ReturnType<typeof world>) => void]>([
    ["a policy change", state => { state.hub.disconnectAll(); }],
    ["shutdown of the hub", state => { state.hub.close(); }],
    ["the listener's stop", state => { state.abort.abort(); }],
    ["maintenance, at the next heartbeat", state => { state.policy.eligible = false; }],
    ["a revoked credential, at the next heartbeat", state => { state.revoke(); }],
  ])("ends the response without another frame on %s", async (_name, end) => {
    const state = world({ heartbeatMs: 1_000 });
    const stream = await serve(state);
    await stream.opening;
    end(state);
    await stream.ended;
    await stream.closed();
    expect(types(stream.frames)).toEqual(["ready"]);
    expect([stream.response.complete, state.hub.streams, state.failures]).toEqual([true, 0, []]);
  });
});

describe("event stream on a response", () => {
  it("destroys the connection when the controller cannot read what an event names", async () => {
    const state = world();
    const stream = await serve(state);
    await stream.opening;
    vi.spyOn(state.fixture.resolver, "resolve").mockImplementation(() => { throw new OperationError("internal", "registration_read_failed"); });
    state.hub.publish({ kinds: ["runtime"], registrationIds: ["reg-a"] });
    await stream.ended;
    await stream.closed();
    expect(types(stream.frames)).toEqual(["ready"]);
    expect([stream.response.complete, state.hub.streams, state.failures]).toEqual([false, 0, []]);
  });

  it("destroys the connection of a client that does not keep up, and writes nothing after that frame", async () => {
    const state = world();
    const texts: string[] = [];
    const response = double(text => { texts.push(text); return texts.length < 2; });
    const opening = await state.open(asResponse(response));
    if (opening.status !== "opened") throw new Error(opening.status);
    state.hub.publish({ kinds: ["runtime"], registrationIds: ["reg-a"] });
    await opening.closed;
    state.hub.publish({ kinds: ["tests"], registrationIds: ["reg-a"] });
    expect(texts).toEqual([
      expect.stringMatching(/^event: ready\ndata: \{"epoch":"[^"]+"\}\n\n$/), 'event: changed\ndata: {"kinds":["runtime"],"registrationIds":["reg-a"],"all":false}\n\n',
    ]);
    expect([response.destroyed, response.ends, state.hub.streams]).toEqual([true, 0, 0]);
  });

  it("answers commit_failed when the first frame cannot be written, and opens nothing", async () => {
    const state = world();
    const response = double(() => { throw new Error("socket /secret"); });
    expect(await state.open(asResponse(response))).toMatchObject({ status: "commit_failed", error: { reason: "release_commit_failed" } });
    expect(state.hub.streams).toBe(0);
  });

  it("opens nothing for a client that left before or during the opening", async () => {
    for (const leave of ["before", "during"] as const) {
      const state = world();
      const writes: string[] = [];
      const response = double(text => { writes.push(text); return true; });
      if (leave === "before") response.destroy();
      const opening = state.open(asResponse(response));
      if (leave === "during") response.destroy();
      expect(await opening).toMatchObject({ status: "refused", error: { category: "unavailable" } });
      expect([writes, response.headersSent, state.hub.streams]).toEqual([[], false, 0]);
    }
  });

  it("destroys an ended response that never flushes, and keeps no listener but the error guard", async () => {
    vi.useFakeTimers();
    const state = world();
    const response = double(() => true);
    const opening = await state.open(asResponse(response));
    if (opening.status !== "opened") throw new Error(opening.status);
    state.hub.disconnectAll();
    await vi.advanceTimersByTimeAsync(EVENTS_END_GRACE_MS - 1);
    expect([response.ends, response.destroyed]).toEqual([1, false]);
    await vi.advanceTimersByTimeAsync(1);
    await opening.closed;
    expect([response.destroyed, response.listenerCount("close"), response.listenerCount("finish"), response.listenerCount("error")]).toEqual([true, 0, 0, 1]);
  });
});
