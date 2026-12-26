import { describe, expect, it } from "vitest";

import { translate, type Locale, type TranslationKey } from "@/i18n/messages";
import { parseUserBackupInput } from "@/shared/contracts/user-backup-operations";
import type { UserExportResultDto, UserScheduleDto } from "@/shared/contracts/user-backup-results";
import {
  appendResults, cadence, changedFields, contentRefused, draftInterval, draftOf, draftProblems, draftSettings, exportFileName, exportsVerdict, formatUntil, lastExport, markWords, mergeResults, newDraft, newScheduleBlocker, nextExport,
  nextReadIn, overlaps, policyFaults, POLL_FIRST_MS, POLL_MAX_MS, readFailureText, rebaseDraft, scheduleNames, scheduleState, searchContent, searchWords, sortSchedules, switched, tooManyOn, writeFailureText,
  type ExportContent, type ExportsOverview,
} from "./exports-model";

const NOW = Date.parse("2026-12-24T10:00:00.000Z");
const at = (minutes: number) => new Date(NOW + minutes * 60_000).toISOString();
const id = (n: number) => `5c4ed01e-0000-4000-8000-${String(n).padStart(12, "0")}`;

const result = (n: number, change: Partial<UserExportResultDto> = {}): UserExportResultDto => ({
  executionId: id(900 + n), scheduleId: id(1), projectId: "web", version: 1, dueAt: at(-60), finishedAt: at(-60), state: "succeeded", reason: null, available: true, ...change,
});
const schedule = (n: number, change: Partial<UserScheduleDto> = {}): UserScheduleDto => ({
  scheduleId: id(n), projectId: "web", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 86_400, retainCount: 10, retainDays: 30, version: 1,
  owner: { kind: "installation" }, own: true, nextAt: at(60), suspended: null, reason: null, retention: "idle", lastResult: null, ...change,
});
const overview = (change: Partial<ExportsOverview> = {}): ExportsOverview => ({
  policy: { enabled: true, minIntervalSeconds: 3_600, maxSchedules: 4, maxBytes: 1, timeoutSeconds: 1, queueLimit: 1, retainCount: 100, retainDays: 365 },
  projects: [{ projectId: "web", name: "Web" }], targets: ["local"], schedules: [], remainingSchedules: 4, busy: false, ...change,
});

const english = (key: TranslationKey, values?: Record<string, string | number>) => translate("en", key, values);

describe("the state of a schedule", () => {
  const stateOf = (value: UserScheduleDto, change: Partial<ExportsOverview> = {}) => scheduleState(value, overview(change), NOW);

  it("names what matters most first", () => {
    const failed = result(1, { state: "failed", reason: "limit" });
    expect([
      schedule(1), schedule(1, { lastResult: result(1, { state: "running" }) }), schedule(1, { enabled: false, suspended: "restored" }), schedule(1, { suspended: "permission_lost", reason: "permission_lost" }),
      schedule(1, { reason: "policy" }), schedule(1, { lastResult: failed }), schedule(1, { retention: "failed", lastResult: result(1) }),
    ].map(value => stateOf(value))).toEqual([
      { kind: "onTime" }, { kind: "running" }, { kind: "off" }, { kind: "suspended", reason: "permission_lost" },
      { kind: "attention", reason: "policy" }, { kind: "attention", reason: "limit" }, { kind: "attention", reason: "retention" },
    ]);
  });

  it("does not hold a failure of earlier settings against the schedule", () => {
    expect(stateOf(schedule(1, { version: 2, lastResult: result(1, { state: "failed", reason: "policy" }) }))).toEqual({ kind: "onTime" });
  });

  it("waits, instead of asking for attention, while the operator's switch or the controller holds every export", () => {
    const off = { policy: { ...overview().policy, enabled: false } };
    expect([stateOf(schedule(1, { reason: "policy" }), off), stateOf(schedule(1, { suspended: "restored" }), off).kind, stateOf(schedule(1, { enabled: false }), off).kind]).toEqual([{ kind: "waiting", reason: "off" }, "suspended", "off"]);
    expect([stateOf(schedule(1), { busy: true }), stateOf(schedule(1, { reason: "busy" }), { busy: true })]).toEqual([{ kind: "waiting", reason: "busy" }, { kind: "waiting", reason: "busy" }]);
    // What an earlier refusal left behind stays a matter for the user.
    expect(stateOf(schedule(1, { reason: "busy" }))).toEqual({ kind: "attention", reason: "busy" });
  });

  it("does not call a schedule on time that should have run", () => {
    expect([at(-1), at(-10), at(-3 * 24 * 60)].map(nextAt => stateOf(schedule(1, { nextAt })).kind)).toEqual(["onTime", "late", "late"]);
  });

  it("puts what needs the user first and what is off last", () => {
    const schedules = [schedule(1, { enabled: false, nextAt: null }), schedule(2, { nextAt: at(90) }), schedule(3, { nextAt: at(30) }), schedule(4, { suspended: "upgraded" })];
    expect(sortSchedules(overview({ schedules }), NOW).map(({ scheduleId }) => scheduleId)).toEqual([id(4), id(3), id(2), id(1)]);
  });

  it("names every rule of the operator a schedule breaks", () => {
    const strict = overview({ targets: ["archive"], policy: { ...overview().policy, minIntervalSeconds: 172_800, retainCount: 5, retainDays: 7 } });
    expect(policyFaults(schedule(1, { projectId: "gone" }), strict)).toEqual(["project", "target", "interval", "retainCount", "retainDays"]);
    expect(policyFaults(schedule(1), overview())).toEqual([]);
  });

  it("tells too many schedules of one owner from any other rule", () => {
    const waiting = [1, 2, 3].map(n => schedule(n, { reason: "policy" }));
    const theirs = schedule(4, { owner: { kind: "account", accountId: "other" }, reason: "policy" });
    const strict = overview({ policy: { ...overview().policy, maxSchedules: 2 }, schedules: [...waiting, theirs] });
    expect([tooManyOn(waiting[0]!, strict), tooManyOn(theirs, strict), tooManyOn(waiting[0]!, { ...strict, schedules: waiting.slice(1) })]).toEqual([true, false, false]);
  });

  it("sums them up", () => {
    const text = (change: Partial<ExportsOverview>) => exportsVerdict(overview(change), NOW).text;
    const off = { ...overview().policy, enabled: false };
    expect([
      text({ schedules: [schedule(1)] }), text({ schedules: [schedule(1, { suspended: "restored" })] }), text({ schedules: [schedule(1, { enabled: false })] }),
      text({ schedules: [schedule(1, { nextAt: at(-10) })] }), text({ schedules: [schedule(1, { nextAt: at(-1) })] }), text({ schedules: [schedule(1)], busy: true }), text({ schedules: [schedule(1)], policy: off }),
    ]).toEqual(["good", "attention", "paused", "late", "good", "busy", "off"]);
  });

  it("finds the next export of the schedules that run", () => {
    const schedules = [schedule(1, { enabled: false, nextAt: at(1) }), schedule(2, { nextAt: at(90) }), schedule(3, { nextAt: at(30) })];
    expect(nextExport(overview({ schedules }))?.scheduleId).toBe(id(3));
    expect(nextExport(overview({ schedules, policy: { ...overview().policy, enabled: false } }))).toBeNull();
  });

  it("names the latest export that is over, however it ended", () => {
    const schedules = [schedule(1, { lastResult: result(1, { dueAt: at(-90) }) }), schedule(2, { lastResult: result(2, { dueAt: at(-30), state: "failed" }) }), schedule(3, { lastResult: result(3, { dueAt: at(0), state: "running" }) })];
    expect([lastExport(overview({ schedules }))?.executionId, lastExport(overview({ schedules: [schedules[2]!] }))]).toEqual([id(902), null]);
  });

  it("tells the schedules of one project apart, and only those", () => {
    const names = (...schedules: UserScheduleDto[]) => [...scheduleNames(schedules, projectId => (projectId === "web" ? "Web" : "API"), english, "en").values()];
    const other = { kind: "account", accountId: "ann" } as const;
    expect(names(schedule(1), schedule(2, { projectId: "api" }))).toEqual(["Web", "API"]);
    expect(names(schedule(1), schedule(2, { intervalSeconds: 604_800 }))).toEqual(["Web · every day", "Web · every week"]);
    expect(names(schedule(1), schedule(2, { targetId: "archive" }), schedule(3, { owner: other }))).toEqual([
      "Web · every day · to local · Owner: the installation", "Web · every day · to archive · Owner: the installation", "Web · every day · to local · Owner: ann",
    ]);
    expect(names(schedule(1), schedule(2))).toEqual(["Web · every day", "Web · every day (2)"]);
  });

  it("says why there can be no new schedule", () => {
    expect([overview(), overview({ projects: [], targets: [] }), overview({ targets: [] }), overview({ remainingSchedules: 0 }), overview({ busy: true })].map(newScheduleBlocker))
      .toEqual([null, "noProject", "noTarget", "limit", "busy"]);
  });
});

describe("reading again", () => {
  it("follows a running or due export at a slowing, bounded pace", () => {
    const running = overview({ schedules: [schedule(1, { lastResult: result(1, { state: "running" }) })] });
    expect([0, 1, 2, 9].map(attempt => nextReadIn(running, NOW, attempt))).toEqual([POLL_FIRST_MS, 2 * POLL_FIRST_MS, 4 * POLL_FIRST_MS, POLL_MAX_MS]);
    expect(nextReadIn(overview({ schedules: [schedule(1, { nextAt: at(-1) })] }), NOW, 0)).toBe(POLL_FIRST_MS);
  });

  it("otherwise waits for the next export, at most a day at a time, and asks for nothing when none is planned", () => {
    expect(nextReadIn(overview({ schedules: [schedule(1, { nextAt: at(10) })] }), NOW, 5)).toBe(602_000);
    expect(nextReadIn(overview({ schedules: [schedule(1, { nextAt: at(3 * 24 * 60) })] }), NOW, 0)).toBe(86_400_000);
    expect(nextReadIn(overview({ schedules: [schedule(1, { enabled: false, nextAt: null })] }), NOW, 0)).toBeNull();
  });
});

describe("a draft", () => {
  it("starts with settings the operator allows", () => {
    expect(draftSettings(newDraft(overview()), true)).toEqual({ projectId: "web", scope: "knowledge-discussions", targetId: "local", enabled: true, intervalSeconds: 86_400, retainCount: 10, retainDays: 30 });
    const strict = overview({ policy: { ...overview().policy, minIntervalSeconds: 172_800, retainCount: 3, retainDays: 7 } });
    expect(newDraft(strict)).toMatchObject({ every: "custom", amount: "2", unit: "days", retainCount: "3", retainDays: "7" });
    expect(draftProblems(newDraft(strict), strict)).toEqual([]);
  });

  it("says an interval in the unit that fits it, and keeps an odd one", () => {
    const shown = (intervalSeconds: number) => draftOf(schedule(1, { intervalSeconds }));
    expect([3_600, 604_800, 21_600, 259_200, 5_400, 100].map(seconds => { const { every, amount, unit } = shown(seconds); return every === "custom" ? `${amount} ${unit}` : every; }))
      .toEqual(["hourly", "weekly", "6 hours", "3 days", "90 minutes", "1.6667 minutes"]);
    expect([100, 5_400, 86_400].map(seconds => draftInterval(shown(seconds)))).toEqual([100, 5_400, 86_400]);
  });

  it("reads a typed interval and names each problem", () => {
    const draft = (amount: string, unit: "minutes" | "hours" | "days" = "hours") => ({ ...newDraft(overview()), every: "custom" as const, amount, unit });
    expect([draftInterval(draft("1,5")), draftInterval(draft(" 2 ", "days")), draftInterval(draft("often")), draftInterval(draft("-1"))]).toEqual([5_400, 172_800, null, null]);
    expect([draft(""), draft("5", "minutes"), draft("31", "days")].map(value => draftProblems(value, overview()))).toEqual([["interval"], ["intervalShort"], ["intervalLong"]]);
    expect(draftProblems({ ...newDraft(overview()), projectId: "gone", targetId: "gone", retainCount: "0", retainDays: "366" }, overview())).toEqual(["project", "target", "retainCount", "retainDays"]);
  });

  it("switches a schedule with an input the contract takes", () => {
    const input = switched(schedule(1, { version: 7, suspended: "restored" }), false);
    expect(parseUserBackupInput("user_backup.save", input)).toEqual(input);
    expect(input).toMatchObject({ enabled: false, scheduleId: id(1), expectedVersion: 7 });
  });

  it("goes on top of somebody else's save, and names what both changed", () => {
    const base = draftOf(schedule(1));
    const mine = { ...base, every: "weekly" as const, retainCount: "20" };
    const theirs = draftOf(schedule(1, { retainCount: 5, retainDays: 60 }));
    expect(changedFields(base, mine)).toEqual(["interval", "retainCount"]);
    expect(overlaps(mine, base, theirs)).toEqual(["retainCount"]);
    expect(draftSettings(rebaseDraft(mine, base, theirs), true)).toMatchObject({ intervalSeconds: 604_800, retainCount: 20, retainDays: 60 });
    // The same end by both is no conflict, and the same interval said in another unit is no change.
    expect(overlaps({ ...base, retainDays: "60" }, base, theirs)).toEqual([]);
    expect(changedFields(base, { ...base, every: "custom", amount: "24", unit: "hours" })).toEqual([]);
  });
});

describe("results", () => {
  const page = (from: number, to: number, nextCursor: string | null = null) => ({ results: Array.from({ length: to - from + 1 }, (_, index) => result(from + index)), nextCursor });
  const numbers = (value: { results: UserExportResultDto[] }) => value.results.map(({ executionId }) => Number(executionId.slice(-3)) - 900);

  it("keeps the older pages behind a fresh first one", () => {
    const merged = mergeResults(page(3, 8, "older"), page(1, 5, "x"));
    expect([numbers(merged), merged.nextCursor]).toEqual([[1, 2, 3, 4, 5, 6, 7, 8], "older"]);
  });

  it("starts anew where the pages no longer meet", () => {
    const fresh = page(1, 3, "x");
    expect([mergeResults(page(7, 9), fresh), mergeResults(null, fresh), mergeResults(page(1, 9), { results: [], nextCursor: null }).results]).toEqual([fresh, fresh, []]);
  });

  it("adds the next page without repeating a result", () => {
    const joined = appendResults(page(1, 3, "x"), page(3, 5));
    expect([numbers(joined), joined.nextCursor]).toEqual([[1, 2, 3, 4, 5], null]);
  });
});

describe("the content of an export", () => {
  it("is not offered where the operator's rules are known to refuse it", () => {
    const refused = (change: Partial<ExportsOverview>, exportable = ["web"], version = 1) => contentRefused(result(1, { version }), overview({ schedules: [schedule(1)], ...change }), new Set(exportable));
    expect([refused({}), refused({ policy: { ...overview().policy, enabled: false } }), refused({ projects: [{ projectId: "api", name: "API" }] }, ["api"]), refused({ targets: ["archive"] })]).toEqual([null, "off", "project", "target"]);
    // An archived project is left out of the overview, and an earlier version may have used another place: only the controller knows.
    expect([refused({ projects: [{ projectId: "api", name: "API" }] }), refused({ projects: [], targets: [] }), refused({ targets: ["archive"] }, ["web"], 9)]).toEqual([null, null, null]);
  });

  const thread = (n: number, title: string, body = "", updatedAt = at(n)) => ({ id: `t${n}`, title, body, revision: 1, createdAt: at(0), updatedAt });
  const reply = (n: number, threadId: string, body: string) => ({ id: `r${n}`, threadId, body, revision: 1, createdAt: at(n), updatedAt: at(n) });
  const content: ExportContent = {
    project: { id: "web", name: "Web" }, threads: [thread(1, "Release plan", "Ship in May"), thread(2, "Colours")],
    replies: [reply(1, "t1", "Agreed on MAY"), reply(2, "t1", "Later"), reply(3, "gone", "Orphan in May")],
  };
  const shown = (query: string) => searchContent(content, query).map(({ thread: found, replies, found: matching }) => [found?.id ?? null, replies.length, matching.map(({ id: own }) => own)]);

  it("shows the latest discussion first, and replies without one last", () => {
    expect(shown("  ")).toEqual([["t2", 0, []], ["t1", 2, ["r1", "r2"]], [null, 1, ["r3"]]]);
  });

  it("finds every word of a query in a title, a body or a reply", () => {
    expect([shown("may"), shown("plan ship"), shown("may colours")]).toEqual([[["t1", 2, ["r1"]], [null, 1, ["r3"]]], [["t1", 2, []]], []]);
  });

  it("marks what was found and nothing else, special characters included", () => {
    expect(markWords("Cost (a+b) is A+B", searchWords("a+b"))).toEqual([
      { text: "Cost (", hit: false }, { text: "a+b", hit: true }, { text: ") is ", hit: false }, { text: "A+B", hit: true },
    ]);
    expect(markWords("plain", [])).toEqual([{ text: "plain", hit: false }]);
  });

  it("names the file after the project and the moment", () => {
    expect(exportFileName("Zażółć / Web", "2026-12-24T10:05:00.000Z")).toMatch(/^export-[a-z0-9-]+-web-20261224-1005\.json$/);
    expect(exportFileName("…", "2026-12-24T10:05:00.000Z")).toBe("export-project-20261224-1005.json");
  });
});

describe("texts", () => {
  it("says the time left in one unit", () => {
    expect([-1, 0.5, 45, 90, 47 * 60, 72 * 60].map(minutes => formatUntil("en", NOW + minutes * 60_000, NOW))).toEqual([null, "in 1 minute", "in 45 minutes", "in 2 hours", "in 47 hours", "in 3 days"]);
  });

  it("says how often as a sentence does, in both languages", () => {
    const said = (locale: Locale) => [60, 5_400, 3_600, 7_200, 86_400, 604_800].map(seconds => cadence(seconds, (key, values) => translate(locale, key, values), locale).replace(/\s/g, " "));
    expect(said("en")).toEqual(["every minute", "every 90 minutes", "every hour", "every 2 hours", "every day", "every week"]);
    expect(said("pl")).toEqual(["co minutę", "co 90 minut", "co godzinę", "co 2 godziny", "co dzień", "co tydzień"]);
  });

  it("explains a known reason alone, and an open outcome always", () => {
    const t = english;
    expect(writeFailureText("conflict", "user_backup_limit", false, t)).toBe(t("exports.reason.limit"));
    expect(writeFailureText("unknown", null, true, t)).toBe(t("projectManage.failure.unknown"));
    // A refusal under the key of an earlier attempt says nothing about that attempt.
    expect(writeFailureText("access", null, true, t)).toBe(`${t("projectManage.failure.unknown")} ${t("projectManage.failure.access")}`);
    expect([writeFailureText("conflict", "user_backup_policy", false, t), readFailureText("failed", "user_backup_policy", t)]).toEqual([t("exports.reason.policy"), t("exports.reason.policyContent")]);
  });
});
