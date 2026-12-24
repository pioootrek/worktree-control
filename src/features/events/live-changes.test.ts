import { describe, expect, it, vi } from "vitest";

import { concerns, createChangeFeed, EVERYTHING_CHANGED } from "./live-changes";

describe("live changes", () => {
  it("concern a panel by kind and by the registration it shows", () => {
    const change = { kinds: ["runtime"], registrationIds: ["web"] } as const;
    expect([concerns(change, ["runtime"]), concerns(change, ["tests"]), concerns(change, ["runtime"], "web"), concerns(change, ["runtime"], "api")]).toEqual([true, false, true, false]);
    // A change that names no registration is about every one.
    expect(concerns(EVERYTHING_CHANGED, ["storage"], "api")).toBe(true);
  });

  it("reach every subscriber until it leaves, also one that leaves while a change is delivered", () => {
    const feed = createChangeFeed();
    const second = vi.fn();
    const leave = feed.subscribe(() => leave());
    feed.subscribe(second);
    feed.publish(EVERYTHING_CHANGED);
    feed.publish(EVERYTHING_CHANGED);
    expect(second).toHaveBeenCalledTimes(2);
  });
});
