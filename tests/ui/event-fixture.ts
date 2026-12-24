import { expect, type Page } from "@playwright/test";

import { EVENTS_SUBSCRIBE, parseEventsSubscribe, type EventKind } from "../../src/shared/contracts/event-operations";
import type { OperationAnswer } from "./coordination-fixture";

/**
 * The fixture's event stream (`events.subscribe`, D3-8b), for both dashboards. A subscription arrives at the fixture's
 * route like any other operation, which records it and admits it under its credential rules; a test route cannot
 * stream, so for an admitted one the page's own `fetch` serves the body, whose frames a test sends with `emitChange`,
 * `emitKnowledgeChange` and `emitEvent`. Nothing is sent on its own but the first `ready` and, as the controller does,
 * a heartbeat every 20 seconds of the page's clock: the page drops a stream it hears nothing from.
 */

const EVENTS_PATH = `/api/operations/${EVENTS_SUBSCRIBE}`;
export const isEventSubscription = (operation: string) => operation === EVENTS_SUBSCRIBE;

/** One subscription as the fixture received it. */
export interface EventSubscriptionCall {
  method: string;
  body: unknown;
  authorization: string | null;
  productToken: string | null;
  cookie: string | null;
  coordination: string | null;
}

/** The subscriptions of one mount and a test's own answer to the next ones; null admits them under the credential rules. */
export interface FixtureEventSubscriptions {
  calls: EventSubscriptionCall[];
  refusal: OperationAnswer | null;
}

/**
 * Records one subscription and answers it. `credential` is the refusal of its credential, or null. The stream takes no
 * coordination handle and no input; a request that carries either is reported in `errors`.
 */
export function answerSubscription(events: FixtureEventSubscriptions, call: EventSubscriptionCall, credential: OperationAnswer | null, errors: string[]): OperationAnswer {
  events.calls.push(call);
  try {
    if (call.coordination !== null) throw new Error("bound");
    parseEventsSubscribe(call.body);
  } catch { errors.push(`Event subscription outside the contract ${JSON.stringify(call.body).slice(0, 256)}`); }
  return credential ?? events.refusal ?? { status: 200, json: {} };
}

interface PageStreams {
  /** Streams open now. */
  active: number;
  /** Streams opened since the page loaded. */
  opened: number;
  emit(type: string, data: unknown): void;
  end(broken: boolean): void;
}
type StreamWindow = typeof window & { fixtureEvents: PageStreams };

const lastRequest = new WeakMap<Page, number>();
/**
 * Waits until the page has sent no API request for a moment. A session reads everything twice at first, because the
 * stream's first `ready` reads it again; a mount waits here, and a test that signs in or reloads itself does before it
 * counts requests or changes an answer. A page that has asked nothing yet has not started: its scripts still load.
 */
export async function quiet(page: Page): Promise<void> {
  const started = Date.now();
  const since = () => Date.now() - Math.max(started, lastRequest.get(page) ?? 0);
  while (!lastRequest.has(page) || since() < 200) await new Promise(resolve => setTimeout(resolve, lastRequest.has(page) ? 200 - since() : 50));
}

/** Lets the page's `fetch` serve the body of each admitted subscription. Call it before the first navigation. */
export async function installEventStreams(page: Page): Promise<void> {
  page.on("request", request => { if (new URL(request.url()).pathname.startsWith("/api/")) lastRequest.set(page, Date.now()); });
  await page.addInitScript(path => {
    const nativeFetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const streams = new Set<{ send(frame: string): void; end(broken: boolean): void }>();
    const frame = (type: string, data: unknown) => `event: ${type}\ndata: ${JSON.stringify(data)}\n\n`;
    const events: PageStreams = {
      active: 0,
      opened: 0,
      emit(type, data) { for (const stream of streams) stream.send(frame(type, data)); },
      end(broken) { for (const stream of [...streams]) stream.end(broken); },
    };
    Object.assign(window, { fixtureEvents: events });
    window.fetch = (async (input, init) => {
      const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url, window.location.href);
      const answer = await nativeFetch(input, init);
      if (url.pathname !== path || answer.status !== 200) return answer;
      await answer.body?.cancel();
      init?.signal?.throwIfAborted();
      let controller: ReadableStreamDefaultController<Uint8Array>;
      let connected = true;
      let beat = 0;
      const release = () => {
        if (!connected) return false;
        connected = false;
        window.clearInterval(beat);
        streams.delete(stream);
        events.active -= 1;
        return true;
      };
      const stream = {
        send(text: string) { if (connected) controller.enqueue(encoder.encode(text)); },
        end(broken: boolean) {
          if (!release()) return;
          if (broken) controller.error(new TypeError("network error"));
          else controller.close();
        },
      };
      const body = new ReadableStream<Uint8Array>({
        start(own) {
          controller = own;
          streams.add(stream);
          events.active += 1;
          events.opened += 1;
          queueMicrotask(() => stream.send(frame("ready", { epoch: "fixture" })));
          beat = window.setInterval(() => stream.send(frame("heartbeat", {})), 20_000);
        },
        cancel() { release(); },
      });
      init?.signal?.addEventListener("abort", () => { if (release()) controller.error(init.signal?.reason); }, { once: true });
      return new Response(body, { headers: { "Content-Type": "text/event-stream" } });
    }) as typeof fetch;
  }, EVENTS_PATH);
}

export const openStreams = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as StreamWindow).fixtureEvents.active);
export const openedStreams = (page: Page): Promise<number> => page.evaluate(() => (window as unknown as StreamWindow).fixtureEvents.opened);
/** Sends one frame on every open stream, once there is one. */
export async function emitEvent(page: Page, type: string, data: unknown = {}): Promise<void> {
  await expect.poll(() => openStreams(page)).toBeGreaterThan(0);
  await page.evaluate(([name, value]) => (window as unknown as StreamWindow).fixtureEvents.emit(name as string, value), [type, data]);
}
/** A `changed` frame about the named registrations, or about every one when none is named. */
export const emitChange = (page: Page, kinds: EventKind[], registrationIds: string[] = []): Promise<void> =>
  emitEvent(page, "changed", { kinds, registrationIds, all: registrationIds.length === 0 });
export const emitKnowledgeChange = (page: Page, projectIds: string[]): Promise<void> => emitEvent(page, "knowledge-changed", { projectIds });
/** Ends every open stream: in order, as a controller that closes it does, or `broken`, as a lost connection. */
export const endStreams = (page: Page, broken = false): Promise<void> =>
  page.evaluate(value => (window as unknown as StreamWindow).fixtureEvents.end(value), broken);
