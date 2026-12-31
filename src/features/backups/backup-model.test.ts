import { describe, expect, it } from "vitest";

import type { BackupJobDto } from "@/shared/contracts/backup-results";
import {
  backupVerdict, byDay, countForm, dayOf, filterCopies, formatElapsed, formatInterval, lastGoodCopy, needs, nextReadIn, policyOptions, recoveryDays, repeatable, reuploadable, settles, takenBefore, wayBack, type BackupEntry, type BackupOverview, type RemoteStatus, type Transfer,
} from "./backup-model";

const now = Date.parse("2026-12-24T12:00:00Z");
const HOUR = 3_600;
const GIB = 1024 ** 3;
const copy = (id: string, patch: Partial<BackupEntry> = {}): BackupEntry => ({
  id, createdAt: "2026-12-24T09:00:00Z", sizeBytes: 1_000, compatibility: "supported", verification: "verified", protected: false, ...patch,
});
const job = (patch: Partial<BackupJobDto> = {}): BackupJobDto => ({ operationId: "op", backupId: "good", state: "succeeded", createdAt: "2026-12-24T09:00:00Z", finishedAt: null, error: null, ...patch });
const overview = (copies: BackupEntry[], schedule: Partial<BackupOverview["schedule"]> = {}, policy: Partial<BackupOverview["policy"]> = {}, operations: BackupJobDto[] = []): BackupOverview => ({
  policy: { destinations: [{ id: "default" }], intervalSeconds: 6 * HOUR, retainCount: 30, retainDays: 30, maxBytes: GIB, timeoutSeconds: 300, queueLimit: 4, networkActions: [], ...policy },
  schedule: { nextAt: null, lastOperation: null, error: null, retention: "idle", ...schedule }, copies, operations,
});
const transfer = (backupId: string, patch: Partial<Transfer> = {}): Transfer => ({
  backupId, dataAt: "2026-12-24T09:00:00Z", sizeBytes: 1_000, state: "confirmed", attempts: 1, nextAt: null, confirmedAt: null, snapshotId: null, error: null, retryGeneration: 0, reconciliation: null, ...patch,
});
const remote = (transfers: Transfer[], patch: Partial<RemoteStatus> = {}): RemoteStatus => {
  const last = transfers.find(({ state }) => state === "confirmed");
  return {
    enabled: true, pending: 0, error: null, lastConfirmed: last ? { backupId: last.backupId, dataAt: last.dataAt, confirmedAt: last.dataAt, snapshotId: "a" } : null, recovery: "not-measured",
    destinationId: "d", rebindGeneration: 0, archives: [], transfers, ...patch,
  };
};
const off = remote([], { enabled: false });
const idsOf = (...args: Parameters<typeof needs>) => needs(...args).map(({ id }) => id);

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
  it("tells a copy that is also off this host from one that is only here, and from one whose transfer is not confirmed", () => {
    const state = overview([copy("good")]);
    expect(backupVerdict(state, off, now)).toEqual({ tone: "good", text: "local" });
    expect(backupVerdict(state, remote([transfer("good")]), now)).toEqual({ tone: "good", text: "offHost" });
    expect(backupVerdict(state, remote([transfer("good", { state: "running" }), transfer("older")]), now)).toEqual({ tone: "good", text: "sending" });
  });

  it("is a problem without a verified copy, whatever else is on the list", () => {
    expect(backupVerdict(overview([]), off, now)).toEqual({ tone: "problem", text: "none" });
    expect(backupVerdict(overview([copy("migration", { verification: "unverified" })]), off, now)).toEqual({ tone: "problem", text: "unusable" });
  });

  it("asks for attention as long as anything needs the user", () => {
    expect(backupVerdict(overview([copy("good")], { error: "backup_failed" }), off, now)).toEqual({ tone: "attention", text: "attention" });
  });
});

describe("what needs the user", () => {
  it("names a schedule that failed, was refused or fell behind, and only the first of these", () => {
    const old = copy("old", { createdAt: "2026-12-23T23:00:00Z" });
    const limit = { reason: "catalog_bytes", current: 9, required: 2, maximum: 10 } as const;
    expect(idsOf(overview([copy("good")]), off, now)).toEqual([]);
    expect(needs(overview([old], { error: "backup_limit", limit }), off, now)).toEqual([{ id: "schedule", job: { error: "backup_limit", limit } }]);
    const failed = job({ state: "failed", error: "backup_failed" });
    expect(needs(overview([copy("good")], { lastOperation: failed }), off, now)).toEqual([{ id: "schedule", job: failed }]);
    expect(idsOf(overview([old]), off, now)).toEqual(["late"]);
  });

  it("does not hold an old failure against a schedule that is switched off, and reminds of a manual copy after a week", () => {
    const manual = { intervalSeconds: null };
    expect(idsOf(overview([copy("good")], { error: "backup_failed", retention: "failed" }, manual), off, now)).toEqual([]);
    expect(idsOf(overview([copy("old", { createdAt: "2026-12-16T09:00:00Z" })], {}, manual), off, now)).toEqual(["manualOnly"]);
  });

  it("names the room before the next copy fails, and a clean-up that failed", () => {
    expect(needs(overview([copy("good", { sizeBytes: 600 })], { retention: "failed" }, { maxBytes: 1_000 }), off, now)).toEqual([{ id: "space", free: 400, next: 600 }, { id: "retention" }]);
  });

  it("names failed transfers, a full queue and copies that stay on this host", () => {
    const state = overview([copy("good")]);
    expect(needs(state, remote([transfer("good", { state: "failed" }), transfer("b", { state: "failed" })]), now)).toEqual([{ id: "remoteFailed", count: 2 }]);
    expect(idsOf(state, remote([transfer("good", { state: "pending" })], { error: "remote_limit" }), now)).toEqual(["remoteFull"]);
    expect(idsOf(state, remote([transfer("old", { dataAt: "2026-12-22T09:00:00Z" })]), now)).toEqual(["remoteBehind"]);
    expect(idsOf(state, remote([]), now)).toEqual(["remoteBehind"]);
    // A copy that has just been made gets its hour.
    expect(idsOf(overview([copy("new", { createdAt: "2026-12-24T11:30:00Z" })]), remote([]), now)).toEqual([]);
  });
});

it("filters copies that can be restored, that are off this host and that have a problem", () => {
  const copies = [copy("good"), copy("unverified", { verification: "unverified" }), copy("damaged", { compatibility: "unsupported" })];
  const ids = (filter: Parameters<typeof filterCopies>[1]) => filterCopies(copies, filter, new Set(["good"])).map(entry => entry.id);
  expect(ids("all")).toEqual(["good", "unverified", "damaged"]);
  expect(ids("restorable")).toEqual(["good", "unverified"]);
  expect(ids("offHost")).toEqual(["good"]);
  expect(ids("problem")).toEqual(["unverified", "damaged"]);
});

it("counts the good and the other copies of each day, today last", () => {
  const today = new Date(2026, 11, 24, 12).getTime();
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
  const days = recoveryDays([copy("a", { createdAt: at(24, 1) }), copy("b", { createdAt: at(24, 11) }), copy("c", { createdAt: at(22, 23), verification: "failed" }), copy("d", { createdAt: at(1, 1) })], today, 3);
  expect(days.map(({ start, good, other }) => [new Date(start).getDate(), good, other])).toEqual([[22, 0, 1], [23, 0, 0], [24, 2, 0]]);
});

it("calls nothing good that the last reads did not bring", () => {
  const state = overview([copy("new", { createdAt: "2026-12-24T11:30:00Z" })]);
  const confirmed = remote([transfer("new", { dataAt: "2026-12-24T11:30:00Z" })]);
  expect(backupVerdict(state, confirmed, now)).toEqual({ tone: "good", text: "offHost" });
  expect(backupVerdict(state, null, now)).toEqual({ tone: "unknown", text: "reading" });
  expect(backupVerdict(state, null, now, { remoteUnread: true })).toEqual({ tone: "unknown", text: "unread" });
  // What an earlier read brought does not stand for the present state.
  expect(backupVerdict(state, confirmed, now, { remoteUnread: true })).toEqual({ tone: "unknown", text: "unread" });
  expect(backupVerdict(state, confirmed, now, { stale: true })).toEqual({ tone: "unknown", text: "offHost" });
});

it("picks the form of a counted noun", () => {
  expect([1, 2, 5, 12, 22, 25].map(count => countForm("pl", count))).toEqual(["one", "few", "many", "many", "few", "many"]);
  expect([0, 1, 2].map(count => countForm("en", count))).toEqual(["many", "one", "many"]);
});

it("groups the copies by the day they were taken, in their order, and the undated ones apart", () => {
  const at = (day: number, hour: number) => new Date(2026, 11, day, hour).toISOString();
  const copies = [copy("a", { createdAt: at(24, 23) }), copy("b", { createdAt: at(24, 0) }), copy("c", { createdAt: at(22, 1) }), copy("d", { createdAt: null })];
  expect(byDay(copies).map(({ day, copies: taken }) => [day === null ? null : new Date(day).getDate(), taken.map(({ id }) => id)])).toEqual([[24, ["a", "b"]], [22, ["c"]], [null, ["d"]]]);
  expect(dayOf(at(24, 23))).toBe(recoveryDays(copies, new Date(2026, 11, 24, 12).getTime(), 3).at(-1)!.start);
});

it("reads again soon while something runs, after the next term otherwise, and never when nothing will run", () => {
  const nextAt = "2026-12-24T14:00:00Z";
  expect(nextReadIn(overview([], {}, {}, [job({ state: "running" })]), off, now, 0)).toBe(3_000);
  expect(nextReadIn(overview([], {}, {}, [job({ state: "queued" })]), off, now, 9)).toBe(60_000);
  expect(nextReadIn(overview([], { nextAt }), off, now, 0)).toBe(2 * HOUR * 1_000 + 2_000);
  expect(nextReadIn(overview([], { nextAt }), remote([transfer("a", { state: "pending", nextAt: now + 60_000 })]), now, 0)).toBe(62_000);
  expect(nextReadIn(overview([], { nextAt: "2026-12-24T11:59:00Z" }), off, now, 1)).toBe(6_000);
  expect(nextReadIn(overview([], { nextAt }, { intervalSeconds: null }), off, now, 0)).toBeNull();
});

it("ends the way back with an access of the session's own mode", () => {
  const steps = (mode: Parameters<typeof wayBack>[0]) => wayBack(mode).map(({ id }) => id);
  const common = ["stop", "inspect", "resume", "upgradeInspect", "upgrade"];
  expect(steps("token")).toEqual([...common, "token", "start"]);
  expect(steps("open")).toEqual([...common, "start"]);
  expect(steps("better-auth")).toEqual([...common, "accounts", "account", "admin", "recover", "start"]);
  // The account on screen may be younger than the copy, so none is named.
  expect(wayBack("better-auth").filter(({ id }) => id === "admin" || id === "recover").every(({ command }) => command.includes(" ACCOUNT_ID "))).toBe(true);
  expect(wayBack("better-auth").find(({ id }) => id === "resume")!.command).toBe("worktree-control auth fence resume --expect PREFLIGHT --mode better-auth");
});

it("says the policy as the options that set it", () => {
  expect(policyOptions(overview([], {}, { networkActions: ["create", "restore"] }).policy)).toBe(
    "--backup-interval-seconds 21600 --backup-retain-count 30 --backup-retain-days 30 --backup-max-bytes 1073741824 --backup-timeout-seconds 300 --backup-queue-limit 4 --backup-ui-actions create,restore");
  expect(policyOptions(overview([], {}, { intervalSeconds: null }).policy)).toMatch(/^--backup-retain-count .*--backup-ui-actions none$/);
});

it("knows what a maintenance backup was taken before", () => {
  const id = "00000000-0000-4000-8000-000000000003";
  expect([`pre-migration-v1-${id}`, `pre-establishment-v49-${id}`, `pre-upgrade-v49-${id}`, `pre-project-id-repair-v49-${id}`, `backup-${id}`].map(takenBefore))
    .toEqual(["migration", "establishment", "upgrade", "projectIdRepair", null]);
});

it("offers an ordinary copy for another upload and never a maintenance backup", () => {
  const archives: RemoteStatus["archives"] = [{ destinationId: "a", receipts: 1, pinned: 0, lastConfirmed: null }];
  const kept = ["pre-migration-v1", "pre-establishment-v49", "pre-upgrade-v49", "pre-project-id-repair-v49"].map(kind => copy(`${kind}-00000000-0000-4000-8000-000000000003`));
  expect(reuploadable([...kept, copy("good")], remote([], { archives })).map(({ id }) => id)).toEqual(["good"]);
});

it("formats an interval in the largest unit that keeps it whole, and a duration to the second", () => {
  const text = (seconds: number) => formatInterval("en", seconds).replace(/\s/g, " ");
  expect([86_400, 21_600, 5_400, 120, 90].map(text)).toEqual(["1 day", "6 hr", "90 min", "2 min", "90 sec"]);
  expect([-5, 4_200, 83_000, 3_723_000].map(formatElapsed)).toEqual(["0:00", "0:04", "1:23", "1:02:03"]);
});

it("lets a request be sent again only while the controller still knows its key", () => {
  expect(repeatable({ sentAt: now - 23 * 3_600_000 }, now)).toBe(true);
  expect(repeatable({ sentAt: now - 24 * 3_600_000 }, now)).toBe(false);
});

it("takes a request for a transfer as settled once the transfers show it, or nothing is left to retry", () => {
  const backupId = "good";
  const state = (change: Partial<Transfer>) => remote([transfer(backupId, change)]);
  expect(settles(state({ state: "failed", retryGeneration: 0 }), { backupId, generation: 1 })).toBe(false);
  expect(settles(state({ state: "pending", retryGeneration: 1 }), { backupId, generation: 1 })).toBe(true);
  expect(settles(state({ state: "confirmed", retryGeneration: 0 }), { backupId, generation: 1 })).toBe(true);
  expect(settles(remote([]), { backupId, generation: null })).toBe(false);
  expect(settles(null, { backupId, generation: 1 })).toBe(false);
});
