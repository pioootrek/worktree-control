import { describe, expect, it } from "vitest";

import { formatAge } from "./view-state";

describe("formatAge", () => {
  const now = Date.parse("2026-12-24T12:00:00Z");
  const minutes = (count: number) => now - count * 60_000;

  it("uses the largest whole unit in both languages", () => {
    expect(formatAge("en", minutes(5), now)).toBe("5 minutes ago");
    expect(formatAge("pl", minutes(5), now)).toBe("5 minut temu");
    expect(formatAge("en", minutes(125), now)).toBe("2 hours ago");
    expect(formatAge("en", minutes(3 * 24 * 60), now)).toBe("3 days ago");
  });

  it("never dates a read in the future", () => {
    expect(formatAge("en", minutes(-10), now)).toBe(formatAge("en", now, now));
  });
});
