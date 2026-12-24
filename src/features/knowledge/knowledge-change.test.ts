import { afterEach, expect, it, vi } from "vitest";

import { subscribeEvents } from "@/features/events/event-stream";
import { everyProjectChanged, knowledgeVersion, NO_KNOWLEDGE_CHANGE, projectsChanged } from "./knowledge-change";

afterEach(() => { vi.unstubAllGlobals(); });

it("keeps a change of the selected project when a frame of the same chunk names another one", async () => {
  const frames = ["a", "b"].map(id => `event: knowledge-changed\ndata: {"projectIds":["${id}"]}\n\n`).join("");
  vi.stubGlobal("fetch", vi.fn(async () => new Response(new ReadableStream({
    start(controller) { controller.enqueue(new TextEncoder().encode(frames)); },
  }), { headers: { "Content-Type": "text/event-stream" } })));
  let change = NO_KNOWLEDGE_CHANGE;
  const received = vi.fn();
  const { close } = subscribeEvents({
    credential: { kind: "open" },
    onChange(frame) {
      received(frame.type);
      if (frame.type === "knowledge-changed") change = projectsChanged(change, frame.projectIds);
    },
    onReady: () => undefined, onDenied: () => undefined, onLost: () => undefined, onUnauthorized: () => undefined,
    page: { hidden: false, addEventListener: () => undefined, removeEventListener: () => undefined },
  });
  await vi.waitFor(() => expect(received).toHaveBeenCalledTimes(2));
  close();
  expect(["a", "b", "c"].map(id => knowledgeVersion(change, id))).toEqual([1, 1, 0]);
});

it("counts a change of every project for each of them, named before or not", () => {
  const change = everyProjectChanged(projectsChanged(NO_KNOWLEDGE_CHANGE, ["a", "constructor"]));
  expect(["a", "constructor", "b", "toString"].map(id => knowledgeVersion(change, id))).toEqual([2, 2, 1, 1]);
  expect(NO_KNOWLEDGE_CHANGE.projects.size).toBe(0);
});
