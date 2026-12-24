import { describe, expect, it } from "vitest";

import type { BackupEntry, BackupOverview } from "@/shared/contracts/backups";
import { backupVerdict, filterCopies, formatInterval, lastGoodCopy } from "./backup-model";

const now = Date.parse("2026-12-24T12:00:00Z");
const copy = (id: string, patch: Partial<BackupEntry> = {}): BackupEntry => ({
  id, createdAt: "2026-12-24T09:00:00Z", sizeBytes: 1_000, compatibility: "supported", verification: "verified", protected: false, ...patch,
});
const overview = (copies: BackupEntry[], schedule: Partial<BackupOverview["schedule"]> = {}, intervalSeconds: number | null = 6 * 3_600): BackupOverview => ({
  policy: { destinationConfigured: true, intervalSeconds, retainCount: 30, retainDays: 30, maxBytes: 1, timeoutSeconds: 300, queueLimit: 4, uiActions: [] },
  schedule: { nextAt: null, lastOperation: null, error: null, retention: "idle", ...schedule }, maintenance: false, copies, operations: [],
});

describe("the last good backup", () => {
  it("is the newest copy that is compatible and verified", () => {
    const copies = [
      copy("old", { createdAt: "2026-12-20T09:00:00Z" }), copy("good"),
      copy("unverified", { createdAt: "2026-12-24T11:00:00Z", verification: "unverified" }),
      copy("damaged", { createdAt: "2026-12-24T11:30:00Z", compatibility: "unsupported" }),
      copy("undated", { createdAt: null }),
    ];
    expect(lastGoodCopy(copies)?.id).toBe("good");
    expect(lastGoodCopy([])).toBeNull();
  });
});

describe("the verdict on backups", () => {
  it("is good only with a recent good copy and a working schedule", () => {
    expect(backupVerdict(overview([copy("good")]), now)).toEqual({ tone: "good", text: "good" });
    expect(backupVerdict(overview([copy("old", { createdAt: "2026-01-01T00:00:00Z" })], {}, null), now)).toEqual({ tone: "good", text: "good" });
  });

  it("names a failed schedule and a copy older than two intervals", () => {
    expect(backupVerdict(overview([copy("good")], { error: "backup_failed" }), now)).toEqual({ tone: "attention", text: "scheduleFailed" });
    expect(backupVerdict(overview([copy("old", { createdAt: "2026-12-23T23:00:00Z" })]), now)).toEqual({ tone: "attention", text: "late" });
  });

  it("is a problem without a verified copy, whatever else is on the list", () => {
    expect(backupVerdict(overview([]), now)).toEqual({ tone: "problem", text: "none" });
    expect(backupVerdict(overview([copy("migration", { verification: "unverified" })]), now)).toEqual({ tone: "problem", text: "unverified" });
  });
});

it("filters copies that can be restored and copies with a problem", () => {
  const copies = [copy("good"), copy("unverified", { verification: "unverified" }), copy("damaged", { compatibility: "unsupported" })];
  const ids = (filter: Parameters<typeof filterCopies>[1]) => filterCopies(copies, filter).map(entry => entry.id);
  expect(ids("all")).toEqual(["good", "unverified", "damaged"]);
  expect(ids("restorable")).toEqual(["good", "unverified"]);
  expect(ids("problem")).toEqual(["unverified", "damaged"]);
});

it("formats an interval in the largest unit that keeps it whole", () => {
  const text = (seconds: number) => formatInterval("en", seconds).replace(/\s/g, " ");
  expect([86_400, 21_600, 5_400, 120, 90].map(text)).toEqual(["1 day", "6 hr", "90 min", "2 min", "90 sec"]);
});
