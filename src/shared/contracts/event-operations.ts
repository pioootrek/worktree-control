import { z } from "zod";
import { copyConfigurationData, registrationId } from "./configuration-fields";

/**
 * `events.subscribe` (D3-8b; dispositions OPEN-9): its input and the frames of
 * its `text/event-stream` answer. Browser-safe: it imports only zod and other
 * shared contracts.
 *
 * Every frame is decided again for the caller when it is released. No frame
 * carries a revision, a count or a sign of something the caller may not read:
 * a client that lost its connection reads again after the next `ready`.
 */

export const EVENTS_SUBSCRIBE = "events.subscribe";
export const EVENTS_INVALID_INPUT = "invalid_events_input";
/** Registrations or projects one frame names; more registrations become `all`. */
export const EVENT_MAX_IDS = 128;
/** Far above the largest valid frame. */
const FRAME_MAX_LENGTH = 64 * 1024;

/** `logs` says only that a server wrote output; its other changes, which may add a line as well, are `runtime`. */
export const eventKinds = Object.freeze(["runtime", "logs", "tests", "storage", "controller", "reservation", "topology", "metadata"] as const);
export type EventKind = (typeof eventKinds)[number];

export const eventsSubscribeSchema = z.strictObject({});
export type EventsSubscribeInput = z.output<typeof eventsSubscribeSchema>;

/** Accepts only `{}`. Every refusal is the same plain `Error`. */
export function parseEventsSubscribe(raw: unknown): EventsSubscribeInput {
  try {
    if (eventsSubscribeSchema.safeParse(copyConfigurationData(raw, "input")).success) return {};
  } catch {
    // Never propagate input or a nested exception.
  }
  throw new Error(EVENTS_INVALID_INPUT);
}

const unique = (values: readonly string[]) => new Set(values).size === values.length;
// Projects and registrations share one ID grammar.
const ids = z.array(registrationId).max(EVENT_MAX_IDS).refine(unique);

const frameSchemas = Object.freeze({
  /** The first frame. Another epoch means another controller run. */
  ready: z.strictObject({ epoch: z.string().regex(/^[A-Za-z0-9-]{1,128}$/) }),
  /** Either the registrations that changed, or `all`: read everything of these kinds again. */
  changed: z.strictObject({ kinds: z.array(z.enum(eventKinds)).min(1).refine(unique), registrationIds: ids, all: z.boolean() })
    .refine(value => value.all === (value.registrationIds.length === 0)),
  "knowledge-changed": z.strictObject({ projectIds: ids.min(1) }),
  heartbeat: z.strictObject({}),
});
type FrameType = keyof typeof frameSchemas;
/** One frame: `type` is the SSE event name, the other fields are its JSON data. */
export type EventFrame = { [K in FrameType]: K extends "heartbeat" ? { type: K } : { type: K } & z.output<(typeof frameSchemas)[K]> }[FrameType];

/** Validates one received frame. Throws `malformed_event` for an unknown name or any data outside its closed schema. */
export function decodeEventFrame(type: string, data: string): EventFrame {
  try {
    if (data.length <= FRAME_MAX_LENGTH && Object.prototype.hasOwnProperty.call(frameSchemas, type)) {
      const schema: z.ZodType = frameSchemas[type as FrameType];
      const result = schema.safeParse(copyConfigurationData(JSON.parse(data), "result"));
      if (result.success) return { type, ...(result.data as object) } as EventFrame;
    }
  } catch {
    // The error must never carry the data or a nested exception.
  }
  throw new Error("malformed_event");
}
