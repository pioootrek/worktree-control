import { AsyncLocalStorage } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { EVENT_MAX_IDS } from "@/shared/contracts/event-operations";
import { accountId } from "@/shared/contracts/operations";
import { EVENT_HUB_LIMITS, EventHub, projectMutationChange } from "./event-hub";

const { windowMs, heartbeatMs } = EVENT_HUB_LIMITS;
const installation = { kind: "installation" } as const;
const account = (name: string) => ({ kind: "account", accountId: accountId(name) }) as const;

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

function open(hub: EventHub, principal: Parameters<EventHub["subscribe"]>[0] = installation) {
  const subscription = hub.subscribe(principal);
  if (typeof subscription === "string") throw new Error(subscription);
  return subscription;
}
/** A subscription whose `ready` is already read. */
async function ready(hub: EventHub) {
  const subscription = open(hub);
  expect(await subscription.next()).toMatchObject({ done: false, value: { type: "ready" } });
  return subscription;
}
/** Whether a read has settled, without waiting for it. */
async function settled(read: Promise<unknown>): Promise<boolean> {
  let done = false;
  void read.then(() => { done = true; });
  await vi.advanceTimersByTimeAsync(0);
  return done;
}
const ended = { done: true, value: undefined };

describe("event hub: items", () => {
  it("starts every subscription with the hub's epoch and keeps what is published before it is read", async () => {
    const hub = new EventHub();
    const first = open(hub), second = open(hub);
    hub.publish({ kinds: ["runtime"], registrationIds: ["reg-1"] });
    const [a, b] = [await first.next(), await second.next()];
    expect(a).toEqual(b);
    const read = first.next();
    expect(await settled(read)).toBe(false);
    await vi.advanceTimersByTimeAsync(windowMs);
    expect(await read).toMatchObject({ value: { type: "registrations-changed" } });
  });

  it("coalesces many publishes of one window, with the kinds of each registration apart and what names none by itself", async () => {
    const hub = new EventHub();
    const subscription = await ready(hub);
    const read = subscription.next();
    for (let index = 0; index < 1_000; index++) hub.publish({ kinds: [index % 2 ? "runtime" : "tests"], registrationIds: ["reg-1"] });
    hub.publish({ kinds: ["storage"], registrationIds: ["reg-2"] });
    hub.publish({ kinds: ["topology"], projectIds: ["project-1"] });
    hub.publish({ kinds: ["controller"] });
    await vi.advanceTimersByTimeAsync(windowMs);
    expect((await read).value).toEqual({
      type: "registrations-changed", registrations: new Map([["reg-1", new Set(["tests", "runtime"])], ["reg-2", new Set(["storage"])]]),
    });
    expect((await subscription.next()).value).toEqual({ type: "changed", projects: new Set(["project-1"]), kinds: new Set(["controller"]) });
    expect(await settled(subscription.next())).toBe(false);
  });

  it("keeps the change beside Knowledge and starts a new window afterwards", async () => {
    const hub = new EventHub();
    const subscription = await ready(hub);
    hub.publishKnowledge("project-1");
    hub.publishKnowledge("project-1");
    hub.publish({ kinds: ["runtime"], registrationIds: ["reg-1"] });
    await vi.advanceTimersByTimeAsync(windowMs);
    expect((await subscription.next()).value).toMatchObject({ type: "registrations-changed" });
    expect((await subscription.next()).value).toEqual({ type: "knowledge-changed", projectIds: ["project-1"] });
    const next = subscription.next();
    hub.publishKnowledge("project-2");
    expect(await settled(next)).toBe(false);
    await vi.advanceTimersByTimeAsync(windowMs);
    expect((await next).value).toEqual({ type: "knowledge-changed", projectIds: ["project-2"] });
  });

  it("keeps at most the frame's number of names, then one change of everything", async () => {
    const hub = new EventHub();
    const subscription = await ready(hub);
    for (let index = 0; index < EVENT_MAX_IDS; index++) hub.publish({ kinds: ["runtime"], registrationIds: [`reg-${index}`] });
    await vi.advanceTimersByTimeAsync(windowMs);
    expect((await subscription.next()).value).toMatchObject({ type: "registrations-changed", registrations: { size: EVENT_MAX_IDS } });
    for (let index = 0; index <= EVENT_MAX_IDS; index++) hub.publish({ kinds: [index === 0 ? "tests" : "storage"], registrationIds: [`reg-${index}`] });
    await vi.advanceTimersByTimeAsync(windowMs);
    expect((await subscription.next()).value).toEqual({ type: "changed", projects: new Set(), kinds: new Set(["tests", "storage"]) });
    hub.publish({ kinds: ["metadata"], registrationIds: ["reg-1"] });
    for (let index = 0; index <= EVENT_MAX_IDS; index++) hub.publish({ kinds: ["topology"], projectIds: [`project-${index}`] });
    await vi.advanceTimersByTimeAsync(windowMs);
    expect((await subscription.next()).value).toEqual({ type: "registrations-changed", registrations: new Map([["reg-1", new Set(["metadata"])]]) });
    expect((await subscription.next()).value).toEqual({ type: "changed", projects: new Set(), kinds: new Set(["topology"]) });
  });

  it("ends a subscription that would lose a Knowledge project", async () => {
    const hub = new EventHub();
    const subscription = await ready(hub);
    for (let index = 0; index <= EVENT_MAX_IDS; index++) hub.publishKnowledge(`project-${index}`);
    expect(await subscription.next()).toEqual(ended);
    expect([hub.streams, vi.getTimerCount()]).toEqual([0, 0]);
  });

  it("beats on a fixed schedule, whatever is published", async () => {
    const hub = new EventHub();
    const subscription = await ready(hub);
    await vi.advanceTimersByTimeAsync(heartbeatMs - 2 * windowMs);
    hub.publish({ kinds: ["runtime"], registrationIds: ["reg-1"] });
    await vi.advanceTimersByTimeAsync(windowMs);
    expect((await subscription.next()).value).toMatchObject({ type: "registrations-changed" });
    const beat = subscription.next();
    await vi.advanceTimersByTimeAsync(windowMs - 1);
    expect(await settled(beat)).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect((await beat).value).toEqual({ type: "heartbeat" });
  });

  it("wakes a reader in the reader's own asynchronous context, so a publisher's admission is never inherited", async () => {
    const hub = new EventHub();
    const context = new AsyncLocalStorage<string>();
    const subscription = await ready(hub);
    const seen: (string | undefined)[] = [];
    const reading = (async () => { await subscription.next(); seen.push(context.getStore()); })();
    context.run("admitted publisher", () => { hub.publish({ kinds: ["controller"] }); });
    await vi.advanceTimersByTimeAsync(windowMs);
    await reading;
    expect(seen).toEqual([undefined]);
  });
});

describe("event hub: budget", () => {
  it("keeps a share for the installation, whatever all accounts hold", () => {
    const hub = new EventHub();
    for (let index = 0; index < 24; index++) open(hub, account(`account-${index}`));
    expect(hub.subscribe(account("one-more"))).toBe("busy");
    for (let index = 0; index < 8; index++) open(hub);
    expect(hub.subscribe(installation)).toBe("busy");
    hub.close();
  });

  it("limits each account, the installation and the total, and frees a slot once", async () => {
    const hub = new EventHub();
    const alice = Array.from({ length: 4 }, () => open(hub, account("alice")));
    expect(hub.subscribe(account("alice"))).toBe("busy");
    const own = Array.from({ length: 16 }, () => open(hub));
    expect(hub.subscribe(installation)).toBe("busy");
    for (const name of ["bob", "carol", "dave"]) for (let index = 0; index < 4; index++) open(hub, account(name));
    expect(hub.streams).toBe(32);
    expect(hub.subscribe(account("erin"))).toBe("busy");

    await own[0].return!();
    await own[0].return!();
    expect(hub.streams).toBe(31);
    // One slot came back, not two; it is any principal's within the total, but alice still holds four.
    expect(hub.subscribe(account("alice"))).toBe("busy");
    open(hub, account("erin"));
    expect(hub.subscribe(account("erin"))).toBe("busy");
    await alice[0].return!();
    open(hub, account("alice"));
    hub.close();
    expect([hub.streams, vi.getTimerCount()]).toEqual([0, 0]);
  });
});

describe("event hub: ends", () => {
  it.each<[string, (hub: EventHub, subscription: AsyncIterableIterator<unknown>) => unknown]>([
    ["the consumer", (_hub, subscription) => subscription.return!()],
    ["a policy change", hub => { hub.disconnectAll(); }],
    ["shutdown", hub => { hub.close(); }],
    ["the lifetime", () => vi.advanceTimersByTimeAsync(windowMs - 1)],
  ])("%s settles a pending read and releases the slot and every timer once", async (_name, end) => {
    // The lifetime ends while a window is still armed, like every other cause here.
    const hub = new EventHub({ lifetimeMs: windowMs - 1 });
    const subscription = await ready(hub);
    const read = subscription.next();
    hub.publish({ kinds: ["runtime"], registrationIds: ["reg-1"] });
    await end(hub, subscription);
    expect(await read).toEqual(ended);
    expect([hub.streams, vi.getTimerCount()]).toEqual([0, 0]);
    // Nothing after the end: a publish arms no timer, a second end frees no second slot.
    hub.publish({ kinds: ["runtime"], registrationIds: ["reg-1"] });
    hub.publishKnowledge("project-1");
    await subscription.return!();
    expect([hub.streams, vi.getTimerCount(), await subscription.next()]).toEqual([0, 0, ended]);
  });

  it("accepts new streams after a policy change, none after shutdown", () => {
    const hub = new EventHub();
    open(hub);
    hub.disconnectAll();
    open(hub);
    hub.close();
    expect(hub.subscribe(installation)).toBe("closed");
  });
});

describe("event hub: the change of a project or registration mutation", () => {
  it.each<[string, Parameters<typeof projectMutationChange>, { kinds?: string[]; registrationIds: string[]; projectIds: string[] }]>([
    ["an attached registration by its own name", ["project-1", "reg-1", "registration.attach"], { registrationIds: ["reg-1"], projectIds: [] }],
    ["a created project without a registration by the project", ["project-1", null, "project.create"], { kinds: ["topology"], registrationIds: [], projectIds: ["project-1"] }],
    ["an archived project by the project", ["project-1", null, "project.archive"], { kinds: ["topology"], registrationIds: [], projectIds: ["project-1"] }],
    ["a detached registration by its former project alone", ["project-1", "reg-1", "registration.detach"], { kinds: ["topology"], registrationIds: [], projectIds: ["project-1"] }],
    ["a moved registration by both", ["project-1", "reg-1", "registration.move"], { registrationIds: ["reg-1"], projectIds: ["project-1"] }],
    ["a registration moved from no project by its own name", [null, "reg-1", "registration.move"], { registrationIds: ["reg-1"], projectIds: [] }],
    ["a detached registration without a project by nothing", [null, "reg-1", "registration.detach"], { kinds: ["topology"], registrationIds: [], projectIds: [] }],
  ])("names %s", (_name, args, names) => {
    expect(projectMutationChange(...args)).toEqual({ kinds: ["topology", "metadata"], ...names });
  });
});
