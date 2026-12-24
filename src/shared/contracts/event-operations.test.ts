import { describe, expect, it } from "vitest";
import { decodeEventFrame, EVENT_MAX_IDS, EVENTS_INVALID_INPUT, eventKinds, parseEventsSubscribe, type EventFrame } from "./event-operations";

const decode = (type: string, data: unknown) => decodeEventFrame(type, JSON.stringify(data));
const many = (count: number) => Array.from({ length: count }, (_, index) => `reg-${index}`);

describe("parseEventsSubscribe", () => {
  it("accepts only an empty object", () => {
    expect(parseEventsSubscribe({})).toEqual({});
    for (const raw of [null, undefined, [], "", 1, { projectId: "project-a" }, { epoch: "e" }, new Map()]) {
      expect(() => parseEventsSubscribe(raw)).toThrow(EVENTS_INVALID_INPUT);
    }
  });
});

describe("decodeEventFrame", () => {
  it("returns each frame under its event name", () => {
    const frames: EventFrame[] = [
      { type: "ready", epoch: "4f9a8b8e-3c51-4c55-9a0f-1d6d5a3f0b21" },
      { type: "changed", kinds: ["runtime", "tests"], registrationIds: ["reg-1"], all: false },
      { type: "changed", kinds: [...eventKinds], registrationIds: [], all: true },
      { type: "changed", kinds: ["storage"], registrationIds: many(EVENT_MAX_IDS), all: false },
      { type: "knowledge-changed", projectIds: ["project-a", "project-b"] },
      { type: "heartbeat" },
    ];
    for (const { type, ...data } of frames) expect(decode(type, data)).toEqual({ type, ...data });
  });

  it.each([
    ["an unknown event", "message", {}],
    ["an inherited name", "constructor", {}],
    ["a revision beside the epoch", "ready", { epoch: "e", revision: 4 }],
    ["an epoch with a line break", "ready", { epoch: "a\nb" }],
    ["no kind", "changed", { kinds: [], registrationIds: ["reg-1"], all: false }],
    ["an unknown kind", "changed", { kinds: ["secrets"], registrationIds: ["reg-1"], all: false }],
    ["a repeated kind", "changed", { kinds: ["runtime", "runtime"], registrationIds: ["reg-1"], all: false }],
    ["`all` that names registrations", "changed", { kinds: ["runtime"], registrationIds: ["reg-1"], all: true }],
    ["an empty change", "changed", { kinds: ["runtime"], registrationIds: [], all: false }],
    ["too many registrations", "changed", { kinds: ["runtime"], registrationIds: many(EVENT_MAX_IDS + 1), all: false }],
    ["a repeated registration", "changed", { kinds: ["runtime"], registrationIds: ["reg-1", "reg-1"], all: false }],
    ["a count of hidden projects", "changed", { kinds: ["runtime"], registrationIds: ["reg-1"], all: false, hidden: 2 }],
    ["no project", "knowledge-changed", { projectIds: [] }],
    ["heartbeat data", "heartbeat", { at: 1 }],
  ])("refuses %s", (_name, type, data) => {
    expect(() => decode(type, data)).toThrow("malformed_event");
  });

  it("refuses text that is not JSON or is too long, without repeating it", () => {
    for (const data of ["", "{", `"${"x".repeat(65 * 1024)}"`]) {
      expect(() => decodeEventFrame("heartbeat", data)).toThrow(/^malformed_event$/);
    }
  });
});
