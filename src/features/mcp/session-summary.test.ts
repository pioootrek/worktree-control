import { describe, expect, it } from "vitest";
import { translate } from "@/i18n/messages";
import { closeReasonText, formatDuration, qualifyingIdleMs, remainingLifetimeMs, sortSessions, type McpSessionView } from "./session-summary";
const now = Date.parse("2026-10-08T12:00:00Z");
const session = (label: number, claims: number, activity: string | null) => ({ label, claims, lastQualifyingActivityAt: activity, createdAt: "2026-10-08T11:00:00Z", closeDueAt: "2026-10-08T12:01:00Z" }) as McpSessionView;
describe("MCP session display observations", () => {
  it("keeps never-active sessions unknown and clamps future activity", () => {
    expect(qualifyingIdleMs(session(1, 0, null), now)).toBeNull();
    expect(qualifyingIdleMs(session(1, 0, "2026-10-08T12:01:00Z"), now)).toBe(0);
    expect(qualifyingIdleMs(session(1, 0, "2026-10-08T11:45:00Z"), now + 1000)).toBe(901_000);
  });
  it("orders claim holders first and sorts idle age in both directions without changing the snapshot", () => {
    const rows = [session(1, 0, "2026-10-08T11:00:00Z"), session(2, 2, "2026-10-08T11:45:00Z"), session(3, 0, null)];
    expect(sortSessions(rows, { field: "claims", descending: true }, now).map(row => row.label)).toEqual([2, 1, 3]);
    expect(sortSessions(rows, { field: "idle", descending: true }, now).map(row => row.label)).toEqual([1, 2, 3]);
    expect(sortSessions(rows, { field: "idle", descending: false }, now).map(row => row.label)).toEqual([2, 1, 3]);
    expect(rows.map(row => row.label)).toEqual([1, 2, 3]);
  });
  it("calculates absolute lifetime independently of the earlier policy close deadline", () => {
    const row = session(1, 0, null);
    expect(remainingLifetimeMs(row, 8 * 3600, now)).toBe(7 * 3600_000);
    expect(remainingLifetimeMs(row, 8 * 3600, now + 8 * 3600_000)).toBe(0);
  });
  it("names a known close reason and never shows an unknown one as a raw code", () => {
    const t = (key: Parameters<typeof translate>[1]) => translate("en", key);
    expect(closeReasonText("idle-expired", t)).toBe("Idle expired");
    expect(closeReasonText("future-reason", t)).toBe("Unknown");
  });
  it("shortens a duration to its two largest units", () => {
    expect([-5, 0, 45_900, 60_000, 125_000, 900_000, 3_605_000, 7 * 3600_000 + 5 * 60_000 + 9000, 8 * 3600_000].map(formatDuration))
      .toEqual(["0 s", "0 s", "45 s", "1 min", "2 min 5 s", "15 min", "1 h", "7 h 5 min", "8 h"]);
  });
});
