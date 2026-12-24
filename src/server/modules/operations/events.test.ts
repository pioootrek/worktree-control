import { describe, expect, it, vi } from "vitest";
import type { EventKind } from "@/shared/contracts/event-operations";
import type { AuthenticationContext } from "./authentication-context";
import type { EventSourceItem } from "./event-ports";
import { OperationError } from "./errors";
import { createEventsSubscribe } from "./events";
import { OperationRegistry } from "./operation";
import { A, createWorld, P, presented } from "./operations-fixture";
import type { StoredPrincipal } from "./requirements";
import { OperationRunner, type StreamReleaseResult } from "./runner";
import { tick } from "./runner-fixture";

/** `events.subscribe` (D3-8b) through the real runner: what each caller may learn from one item. */
const visible = P("project-visible"), second = P("project-second"), hidden = P("project-hidden");
const registration = (id: string) => ({ kind: "registration" as const, id });
const turns = async () => { for (let index = 0; index < 5; index++) await tick(); };

const registrations = (entries: Record<string, EventKind[]>): EventSourceItem =>
  ({ type: "registrations-changed", registrations: new Map(Object.entries(entries).map(([id, kinds]) => [id, new Set(kinds)])) });
const unnamed = (kinds: EventKind[], ...projects: string[]): EventSourceItem => ({ type: "changed", projects: new Set(projects), kinds: new Set(kinds) });

function world() {
  const fixture = createWorld();
  fixture.resolver.addProject(visible).addProject(second).addProject(hidden)
    .put(registration("reg-a"), visible).put(registration("reg-b"), second).put(registration("reg-x"), hidden).put(registration("reg-none"), null);
  // Neither context carries a coordination session, as a browser subscription.
  const reader = A("reader");
  fixture.grants.account(reader, "human");
  for (const projectId of [visible, second]) fixture.grants.grant({ accountId: reader, role: "reader", scope: { kind: "project", projectId } });
  fixture.verifier.register("cookie", "provider_session", "provider-reader", { kind: "human", accountId: reader }, { evidence: { authenticatedAt: fixture.clock.now - 1_000 } });
  fixture.verifier.register("wsi", "installation_token", "installation-1", { kind: "installation" });
  const contexts = {
    reader: fixture.boundary("better-auth", "api").mint(presented({ providerSession: { secret: "cookie" }, browserHeaders: true })),
    installation: fixture.boundary("token", "api").mint(presented({ bearers: [{ class: "installation_token", secret: "wsi" }] })),
  };

  const principals: StoredPrincipal[] = [];
  const pending: EventSourceItem[] = [{ type: "ready", epoch: "epoch-1" }];
  const state: { answer: "open" | "busy" | "closed"; returns: number } = { answer: "open", returns: 0 };
  let read: ((result: IteratorResult<EventSourceItem>) => void) | null = null;
  const done: IteratorResult<EventSourceItem> = { done: true, value: undefined };
  const source: AsyncIterableIterator<EventSourceItem> = {
    next: () => {
      const value = pending.shift();
      return value ? Promise.resolve({ done: false, value }) : new Promise(resolve => { read = resolve; });
    },
    return: () => { state.returns++; read?.(done); return Promise.resolve(done); },
    [Symbol.asyncIterator]() { return this; },
  };
  const operation = new OperationRegistry().register(createEventsSubscribe({
    source: { subscribe: principal => { principals.push(principal); return state.answer === "open" ? source : state.answer; } },
    resolver: fixture.resolver,
  }));
  const abort = new AbortController();
  const frames: object[] = [], refusals: object[] = [];
  const subscribe = (context: AuthenticationContext, raw: unknown = {}): Promise<StreamReleaseResult> => new OperationRunner(fixture.runtime()).streamRelease<object>(operation, context, raw, {
    eligible: () => true, connected: () => true, deadline: fixture.clock.now + 10_000, signal: abort.signal,
    commit: frame => { frames.push(frame); return true; }, refuse: error => { refusals.push(error); },
  });
  /** Releases one item and returns the frames it produced. */
  const send = async (item: EventSourceItem): Promise<object[]> => {
    await turns();
    const before = frames.length;
    if (read) { const waiting = read; read = null; waiting({ done: false, value: item }); } else pending.push(item);
    await turns();
    return frames.slice(before);
  };
  return { fixture, reader, contexts, operation, state, principals, frames, refusals, abort, subscribe, send };
}

describe("events.subscribe: opening", () => {
  it("is served on the API listener only and starts with ready", async () => {
    const registry = new OperationRegistry();
    const { operation, contexts, frames, principals, abort, subscribe } = world();
    registry.register(operation);
    expect((["api", "mcp", "unix", "worker", "offline"] as const).filter(listener => registry.availableOn("events.subscribe", listener))).toEqual(["api"]);
    const result = subscribe(contexts.reader);
    await turns();
    expect(frames).toEqual([{ type: "ready", epoch: "epoch-1" }]);
    expect(principals).toEqual([{ kind: "account", accountId: "reader" }]);
    abort.abort();
    expect(await result).toEqual({ status: "ended", error: null });
  });

  it("refuses input, a presented coordination session, a full budget and a closed source", async () => {
    const input = world();
    await input.subscribe(input.contexts.reader, { projectId: visible });
    expect(input.refusals).toMatchObject([{ category: "invalid_request", reason: "invalid_events_input" }]);

    const session = world();
    const bound = session.fixture.human("bound");
    session.fixture.grants.grant({ accountId: bound.id, role: "reader", scope: { kind: "project", projectId: visible } });
    await session.subscribe(bound.context);
    expect(session.refusals).toMatchObject([{ category: "unauthenticated", reason: "invalid_coordination_presentation" }]);
    expect(session.principals).toEqual([]);

    for (const [answer, error] of [["busy", { category: "busy", reason: "too_many_streams", retry: "retry" }], ["closed", { category: "unavailable", reason: "stream_closed", retry: "retry" }]] as const) {
      const full = world();
      full.state.answer = answer;
      expect(await full.subscribe(full.contexts.reader)).toEqual({ status: "committed" });
      expect([full.frames, full.refusals]).toMatchObject([[], [error]]);
    }
  });

  it("refuses an account without any readable project before it takes a slot", async () => {
    const { fixture, reader, contexts, refusals, principals, subscribe } = world();
    fixture.grants.revokeAll(reader);
    await subscribe(contexts.reader);
    expect(refusals).toMatchObject([{ category: "forbidden", reason: "permission_denied" }]);
    expect(principals).toEqual([]);
  });
});

describe("events.subscribe: what a frame may tell", () => {
  it("names visible registrations with their own kinds only", async () => {
    const { contexts, abort, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    expect(await send(registrations({ "reg-x": ["runtime"], "reg-a": ["tests", "storage"], "reg-gone": ["metadata"], "reg-none": ["topology"] })))
      .toEqual([{ type: "changed", kinds: ["tests", "storage"], registrationIds: ["reg-a"], all: false }]);
    abort.abort();
    await result;
  });

  it("releases no frame at all for hidden, parentless and removed registrations, hidden projects and hidden Knowledge", async () => {
    const { contexts, abort, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    expect(await send(registrations({ "reg-x": ["runtime"], "reg-none": ["runtime"], "reg-gone": ["runtime"] }))).toEqual([]);
    expect(await send(unnamed([], hidden))).toEqual([]);
    expect(await send({ type: "knowledge-changed", projectIds: [hidden] })).toEqual([]);
    expect(await send({ type: "heartbeat" })).toEqual([{ type: "heartbeat" }]);
    abort.abort();
    await result;
  });

  it("answers `all` for the controller and for a visible project, without names", async () => {
    const { contexts, abort, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    expect(await send(unnamed(["controller"], hidden))).toEqual([{ type: "changed", kinds: ["controller"], registrationIds: [], all: true }]);
    expect(await send(unnamed([], visible, hidden))).toEqual([{ type: "changed", kinds: ["topology"], registrationIds: [], all: true }]);
    expect(await send(unnamed(["storage"], visible))).toEqual([{ type: "changed", kinds: ["storage", "topology"], registrationIds: [], all: true }]);
    abort.abort();
    await result;
  });

  it("ends the stream when the registrations cannot be read at all, instead of staying open and silent", async () => {
    const { fixture, contexts, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    vi.spyOn(fixture.resolver, "resolve").mockImplementation(() => { throw new OperationError("internal", "registration_read_failed"); });
    expect(await send(registrations({ "reg-a": ["runtime"] }))).toEqual([]);
    expect(await result).toMatchObject({ status: "ended", error: { category: "internal" } });
  });

  it("ends the stream when a reader failure comes with an unusable row", async () => {
    const { fixture, contexts, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    vi.spyOn(fixture.resolver, "resolve").mockImplementation(({ id }) => {
      throw new OperationError("internal", id === "reg-a" ? "invalid_stored_registration" : "registration_read_failed");
    });
    expect(await send(registrations({ "reg-a": ["runtime"], "reg-b": ["runtime"] }))).toEqual([]);
    expect(await result).toMatchObject({ status: "ended", error: { category: "internal" } });
  });

  it("withholds a registration the resolver cannot carry and keeps every stream and the other names", async () => {
    const { fixture, contexts, abort, subscribe, send } = world();
    const resolve = fixture.resolver.resolve.bind(fixture.resolver);
    vi.spyOn(fixture.resolver, "resolve").mockImplementation((reference, ...rest) => {
      if (reference.id === "reg-broken") throw new OperationError("internal", "registration_unstamped");
      return resolve(reference, ...rest);
    });
    const result = subscribe(contexts.reader);
    expect(await send(registrations({ "reg-broken": ["runtime"] }))).toEqual([]);
    expect(await send(registrations({ "reg-broken": ["runtime"], "reg-a": ["tests"], "reg-x": ["storage"] })))
      .toEqual([{ type: "changed", kinds: ["tests"], registrationIds: ["reg-a"], all: false }]);
    expect(await send({ type: "heartbeat" })).toEqual([{ type: "heartbeat" }]);
    abort.abort();
    await result;
  });

  it("shows full authority a registration without a parent, never one that no longer exists", async () => {
    const { contexts, principals, abort, subscribe, send } = world();
    const result = subscribe(contexts.installation);
    expect(await send(registrations({ "reg-none": ["runtime"], "reg-x": ["runtime"], "reg-gone": ["tests"] })))
      .toEqual([{ type: "changed", kinds: ["runtime"], registrationIds: ["reg-none", "reg-x"], all: false }]);
    expect(principals).toEqual([{ kind: "installation" }]);
    abort.abort();
    await result;
  });

  it("follows a moved registration to its parent at release", async () => {
    const { fixture, contexts, abort, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    const both = registrations({ "reg-a": ["runtime"], "reg-x": ["storage"] });
    fixture.resolver.move(registration("reg-a"), hidden).move(registration("reg-x"), visible);
    expect(await send(both)).toEqual([{ type: "changed", kinds: ["storage"], registrationIds: ["reg-x"], all: false }]);
    abort.abort();
    await result;
  });

  it("filters Knowledge projects by knowledge:read", async () => {
    const { contexts, abort, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    expect(await send({ type: "knowledge-changed", projectIds: [hidden, second, visible] })).toEqual([{ type: "knowledge-changed", projectIds: [second, visible] }]);
    abort.abort();
    await result;
  });
});

describe("events.subscribe: losing access", () => {
  it("keeps the stream after the loss of one project, and ends it silently with the last", async () => {
    const { fixture, reader, contexts, state, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    const both = () => registrations({ "reg-a": ["runtime"], "reg-b": ["tests"] });
    expect(await send(both())).toMatchObject([{ registrationIds: ["reg-a", "reg-b"] }]);
    fixture.grants.revokeAll(reader).grant({ accountId: reader, role: "reader", scope: { kind: "project", projectId: visible } });
    expect(await send(both())).toEqual([{ type: "changed", kinds: ["runtime"], registrationIds: ["reg-a"], all: false }]);
    expect(await send(registrations({ "reg-b": ["tests"] }))).toEqual([]);
    fixture.grants.revokeAll(reader);
    expect(await send(both())).toEqual([]);
    expect(await result).toMatchObject({ status: "ended", error: { reason: "permission_denied" } });
    expect(state.returns).toBe(1);
  });

  it("ends at the next heartbeat after a revocation, without writing it", async () => {
    const { fixture, contexts, state, frames, refusals, subscribe, send } = world();
    const result = subscribe(contexts.reader);
    await turns();
    fixture.verifier.revoke("provider_session", "provider-reader");
    expect(await send({ type: "heartbeat" })).toEqual([]);
    expect(await result).toMatchObject({ status: "ended", error: { category: "unauthenticated" } });
    expect([frames.length, refusals, state.returns]).toEqual([1, [], 1]);
  });
});
