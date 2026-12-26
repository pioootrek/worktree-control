import { formatInterval } from "@/features/backups/backup-model";
import { FAILURE_KEYS, reasonKey, type FailureKind, type ReadFailure } from "@/features/projects/project-management-model";
import type { Locale, Translate, TranslationKey } from "@/i18n/messages";
import type { DiffRecord } from "@/lib/diff";
import {
  USER_BACKUP_MAX_INTERVAL_SECONDS, USER_BACKUP_MIN_INTERVAL_SECONDS, USER_BACKUP_SCOPE, type UserBackupInput, type UserScheduleSettings,
} from "@/shared/contracts/user-backup-operations";
import type { UserBackupResult, UserExportReason, UserExportResultDto, UserScheduleDto, UserScheduleSuspension } from "@/shared/contracts/user-backup-results";

/** The export schedules without React: what state a schedule is in, what a draft may save, and how results are read. */

export type ExportsOverview = UserBackupResult<"user_backup.overview">;
export type ExportResults = UserBackupResult<"user_backup.status">;
export type ExportContent = UserBackupResult<"user_backup.artifact">["data"];

const HOUR = 3_600;
const DAY = 86_400;

// The state of a schedule -----------------------------------------------------------

/** The settings the operator's policy does not allow, or whose project the session may not export. */
export type PolicyFault = "project" | "target" | "interval" | "retainCount" | "retainDays";

type Allowed = Pick<ExportsOverview, "policy" | "projects" | "targets">;

export function policyFaults(settings: Omit<UserScheduleSettings, "enabled" | "scope">, { policy, projects, targets }: Allowed): PolicyFault[] {
  return [
    ...(projects.some(({ projectId }) => projectId === settings.projectId) ? [] : ["project" as const]),
    ...(targets.includes(settings.targetId) ? [] : ["target" as const]),
    ...(settings.intervalSeconds < policy.minIntervalSeconds ? ["interval" as const] : []),
    ...(settings.retainCount > policy.retainCount ? ["retainCount" as const] : []),
    ...(settings.retainDays > policy.retainDays ? ["retainDays" as const] : []),
  ];
}

const sameOwner = (a: UserScheduleDto["owner"], b: UserScheduleDto["owner"]) =>
  (a.kind === "account" ? b.kind === "account" && a.accountId === b.accountId : a.kind === b.kind);

/** The owner has more schedules on than the operator allows now: they wait until enough are switched off. */
export const tooManyOn = ({ enabled, reason, owner }: UserScheduleDto, { policy, schedules }: ExportsOverview): boolean =>
  enabled && reason === "policy" && schedules.filter(other => other.enabled && sameOwner(other.owner, owner)).length > policy.maxSchedules;

const active = (result: UserExportResultDto | null) => result?.state === "queued" || result?.state === "running";

export type ScheduleState =
  | { kind: "onTime" | "running" | "off" }
  /** Due for a while, but not started. */
  | { kind: "late" }
  /** On and in order, but nothing runs now: the operator switched all exports off, or the controller takes no work. */
  | { kind: "waiting"; reason: "off" | "busy" }
  | { kind: "suspended"; reason: UserScheduleSuspension }
  /** On, but its last export or its clean-up did not succeed, or the next one will be refused. */
  | { kind: "attention"; reason: UserExportReason | "retention" };

/** A schedule that is due starts within a second; after this time something holds it back. */
export const LATE_MS = 5 * 60_000;

export function scheduleState(schedule: UserScheduleDto, { policy, busy }: ExportsOverview, now: number): ScheduleState {
  const { enabled, suspended, reason, lastResult, version, retention, nextAt } = schedule;
  if (!enabled) return { kind: "off" };
  if (suspended !== null) return { kind: "suspended", reason: suspended };
  if (!policy.enabled) return { kind: "waiting", reason: "off" };
  if (busy && reason === "busy") return { kind: "waiting", reason: "busy" };
  if (reason !== null) return { kind: "attention", reason };
  if (active(lastResult)) return { kind: "running" };
  // A result of an older version says nothing about the settings that replaced it.
  if (lastResult !== null && lastResult.version === version && lastResult.state !== "succeeded") return { kind: "attention", reason: lastResult.reason ?? "failed" };
  if (retention === "failed") return { kind: "attention", reason: "retention" };
  if (busy) return { kind: "waiting", reason: "busy" };
  return { kind: nextAt !== null && now - Date.parse(nextAt) > LATE_MS ? "late" : "onTime" };
}

const needsAttention = ({ kind }: ScheduleState): boolean => kind === "suspended" || kind === "attention";

/** Schedules that need the user first, then by the next export; those that are off come last. */
export function sortSchedules(overview: ExportsOverview, now: number): UserScheduleDto[] {
  const rank = (schedule: UserScheduleDto) => (needsAttention(scheduleState(schedule, overview, now)) ? 0 : schedule.enabled ? 1 : 2);
  const next = ({ nextAt }: UserScheduleDto) => (nextAt === null ? Infinity : Date.parse(nextAt));
  return [...overview.schedules].sort((a, b) => rank(a) - rank(b) || (next(a) === next(b) ? 0 : next(a) - next(b)) || (a.scheduleId < b.scheduleId ? -1 : 1));
}

export interface ExportsVerdict {
  tone: "good" | "attention" | "unknown";
  text: "off" | "busy" | "attention" | "late" | "paused" | "good";
  count: number;
}

export function exportsVerdict(overview: ExportsOverview, now: number): ExportsVerdict {
  const { policy, busy, schedules } = overview;
  const states = schedules.map(schedule => scheduleState(schedule, overview, now));
  const count = states.filter(needsAttention).length;
  if (!policy.enabled) return { tone: "attention", text: "off", count };
  if (busy) return { tone: "attention", text: "busy", count };
  if (count > 0) return { tone: "attention", text: "attention", count };
  if (states.every(({ kind }) => kind === "off")) return { tone: "unknown", text: "paused", count };
  if (states.some(({ kind }) => kind === "late")) return { tone: "attention", text: "late", count };
  return { tone: "good", text: "good", count };
}

/** The next export of all schedules that will run. */
export function nextExport({ policy, schedules }: ExportsOverview): UserScheduleDto & { nextAt: string } | null {
  if (!policy.enabled) return null;
  let next: UserScheduleDto & { nextAt: string } | null = null;
  for (const schedule of schedules) {
    if (!schedule.enabled || schedule.nextAt === null) continue;
    if (next === null || Date.parse(schedule.nextAt) < Date.parse(next.nextAt)) next = { ...schedule, nextAt: schedule.nextAt };
  }
  return next;
}

/** The latest export of all schedules that is over, however it ended. */
export const lastExport = ({ schedules }: ExportsOverview): UserExportResultDto | null =>
  schedules.flatMap(({ lastResult }) => (lastResult === null || active(lastResult) ? [] : [lastResult])).sort((a, b) => Date.parse(b.dueAt) - Date.parse(a.dueAt))[0] ?? null;

export type NewScheduleBlocker = "busy" | "noProject" | "noTarget" | "limit";

/** Why the session cannot add a schedule now, where the policy is on. */
export function newScheduleBlocker({ projects, targets, remainingSchedules, busy }: ExportsOverview): NewScheduleBlocker | null {
  if (projects.length === 0) return "noProject";
  if (targets.length === 0) return "noTarget";
  if (remainingSchedules === 0) return "limit";
  return busy ? "busy" : null;
}

// When to read again ----------------------------------------------------------------

export const POLL_FIRST_MS = 5_000;
export const POLL_MAX_MS = 60_000;
/** The longest pause: a read in between costs little, and the next one is counted anew from its answer. */
const TIMER_MAX_MS = DAY * 1_000;

/** The pause before the next of a row of reads nobody asked for. */
export const slowing = (attempt: number): number => Math.min(POLL_FIRST_MS * 2 ** attempt, POLL_MAX_MS);

/** An export runs or is due, or the controller takes no work now: this changes by itself soon. */
export function inMotion(overview: ExportsOverview, now: number): boolean {
  const next = nextExport(overview);
  return overview.busy || (next !== null && Date.parse(next.nextAt) <= now) || overview.schedules.some(({ lastResult }) => active(lastResult));
}

/**
 * How long until the schedules are read again without the user: soon and ever slower while an export runs or is due
 * (`attempt` counts these reads), right after the next export otherwise, and not at all when nothing will run.
 */
export function nextReadIn(overview: ExportsOverview, now: number, attempt: number): number | null {
  if (inMotion(overview, now)) return slowing(attempt);
  const next = nextExport(overview);
  if (next === null) return null;
  return Math.min(Date.parse(next.nextAt) - now + 2_000, TIMER_MAX_MS);
}

// A draft ---------------------------------------------------------------------------

export const INTERVAL_PRESETS = Object.freeze({ hourly: HOUR, daily: DAY, weekly: 7 * DAY });
export type IntervalPreset = keyof typeof INTERVAL_PRESETS;
export const INTERVAL_UNITS = Object.freeze({ minutes: 60, hours: HOUR, days: DAY });
export type IntervalUnit = keyof typeof INTERVAL_UNITS;
/** The most a schedule may ask to keep, whatever the policy says. */
const RETAIN_COUNT_MAX = 1_000;
const RETAIN_DAYS_MAX = 3_650;

export interface ScheduleDraft {
  readonly projectId: string;
  readonly targetId: string;
  readonly every: IntervalPreset | "custom";
  /** The typed custom interval; it counts only with `every` "custom". */
  readonly amount: string;
  readonly unit: IntervalUnit;
  readonly retainCount: string;
  readonly retainDays: string;
}

export const minimumInterval = ({ minIntervalSeconds }: ExportsOverview["policy"]): number => Math.max(USER_BACKUP_MIN_INTERVAL_SECONDS, minIntervalSeconds);
export const retentionLimits = ({ retainCount, retainDays }: ExportsOverview["policy"]) =>
  ({ retainCount: Math.min(RETAIN_COUNT_MAX, retainCount), retainDays: Math.min(RETAIN_DAYS_MAX, retainDays) });

function intervalDraft(seconds: number): Pick<ScheduleDraft, "every" | "amount" | "unit"> {
  const preset = (Object.keys(INTERVAL_PRESETS) as IntervalPreset[]).find(name => INTERVAL_PRESETS[name] === seconds);
  const unit = (["days", "hours"] as const).find(name => seconds % INTERVAL_UNITS[name] === 0) ?? "minutes";
  // An interval saved elsewhere may not be whole minutes.
  return { every: preset ?? "custom", amount: String(Number((seconds / INTERVAL_UNITS[unit]).toFixed(4))), unit };
}

export const draftOf = ({ projectId, targetId, intervalSeconds, retainCount, retainDays }: Omit<UserScheduleSettings, "enabled" | "scope">): ScheduleDraft =>
  ({ projectId, targetId, ...intervalDraft(intervalSeconds), retainCount: String(retainCount), retainDays: String(retainDays) });

/** Daily where the operator allows it, and a retention that fits. */
export function newDraft({ policy, projects, targets }: Allowed): ScheduleDraft {
  const limits = retentionLimits(policy);
  return draftOf({
    projectId: projects[0]?.projectId ?? "", targetId: targets[0] ?? "", intervalSeconds: Math.max(DAY, minimumInterval(policy)),
    retainCount: Math.min(10, limits.retainCount), retainDays: Math.min(30, limits.retainDays),
  });
}

/** The interval in seconds, or null for a text that is no number. */
export function draftInterval({ every, amount, unit }: ScheduleDraft): number | null {
  if (every !== "custom") return INTERVAL_PRESETS[every];
  const text = amount.trim().replace(",", ".");
  return /^\d{1,7}(?:\.\d{1,4})?$/.test(text) ? Math.round(Number(text) * INTERVAL_UNITS[unit]) : null;
}

const whole = (text: string): number | null => (/^\d{1,6}$/.test(text.trim()) ? Number(text) : null);

export type DraftProblem = "project" | "target" | "interval" | "intervalShort" | "intervalLong" | "retainCount" | "retainDays";

export function draftProblems(draft: ScheduleDraft, { policy, projects, targets }: Allowed): DraftProblem[] {
  const seconds = draftInterval(draft);
  const limits = retentionLimits(policy);
  const count = whole(draft.retainCount);
  const days = whole(draft.retainDays);
  return [
    ...(projects.some(({ projectId }) => projectId === draft.projectId) ? [] : ["project" as const]),
    ...(targets.includes(draft.targetId) ? [] : ["target" as const]),
    ...(seconds === null ? ["interval" as const] : seconds < minimumInterval(policy) ? ["intervalShort" as const] : seconds > USER_BACKUP_MAX_INTERVAL_SECONDS ? ["intervalLong" as const] : []),
    ...(count === null || count < 1 || count > limits.retainCount ? ["retainCount" as const] : []),
    ...(days === null || days < 1 || days > limits.retainDays ? ["retainDays" as const] : []),
  ];
}

/** What a draft without problems saves. */
export const draftSettings = (draft: ScheduleDraft, enabled: boolean): UserScheduleSettings => ({
  projectId: draft.projectId, scope: USER_BACKUP_SCOPE, targetId: draft.targetId, enabled, intervalSeconds: draftInterval(draft) ?? 0,
  retainCount: whole(draft.retainCount) ?? 0, retainDays: whole(draft.retainDays) ?? 0,
});

export type ScheduleSave = UserBackupInput<"user_backup.save">;

/** A save of a schedule as it is, switched on or off. Saving a suspended one again resumes it. */
export const switched = ({ projectId, scope, targetId, intervalSeconds, retainCount, retainDays, scheduleId, version }: UserScheduleDto, enabled: boolean): ScheduleSave =>
  ({ projectId, scope, targetId, enabled, intervalSeconds, retainCount, retainDays, scheduleId, expectedVersion: version });

// Somebody else's save --------------------------------------------------------------

type Field = "projectId" | "targetId" | "interval" | "retainCount" | "retainDays";
const FIELDS: readonly Field[] = ["projectId", "targetId", "interval", "retainCount", "retainDays"];
const fieldOf = (draft: ScheduleDraft, field: Field): string => (field === "interval" ? String(draftInterval(draft) ?? draft.amount) : draft[field].trim());

export const changedFields = (from: ScheduleDraft, to: ScheduleDraft): Field[] => FIELDS.filter(field => fieldOf(from, field) !== fieldOf(to, field));

/** The draft's own changes on top of `theirs`, a later version of the schedule it started from. */
export function rebaseDraft(draft: ScheduleDraft, base: ScheduleDraft, theirs: ScheduleDraft): ScheduleDraft {
  const mine = changedFields(base, draft);
  const { projectId, targetId, every, amount, unit, retainCount, retainDays } = draft;
  return {
    ...theirs,
    ...(mine.includes("projectId") ? { projectId } : {}), ...(mine.includes("targetId") ? { targetId } : {}),
    ...(mine.includes("interval") ? { every, amount, unit } : {}),
    ...(mine.includes("retainCount") ? { retainCount } : {}), ...(mine.includes("retainDays") ? { retainDays } : {}),
  };
}

/** The fields both sides changed to different ends: applying the draft overrides them. */
export function overlaps(draft: ScheduleDraft, base: ScheduleDraft, theirs: ScheduleDraft): Field[] {
  const also = changedFields(base, theirs);
  return changedFields(base, draft).filter(field => also.includes(field) && fieldOf(draft, field) !== fieldOf(theirs, field));
}

export const FIELD_KEYS = Object.freeze({
  projectId: "exports.field.project", targetId: "exports.field.target", interval: "exports.field.interval", retainCount: "exports.field.retainCount", retainDays: "exports.field.retainDays",
  enabled: "exports.field.enabled",
} as const satisfies Record<Field | "enabled", TranslationKey>);

/** What a draft says in one field, as typed where it is no valid value yet. */
export function draftText(draft: ScheduleDraft, field: Field, projectName: (projectId: string) => string, t: Translate, locale: Locale): string {
  const seconds = draftInterval(draft);
  if (field === "interval") return seconds === null ? draft.amount : cadence(seconds, t, locale);
  return field === "projectId" ? projectName(draft.projectId) : draft[field];
}

/** The settings as named, readable fields, for a difference. */
export function settingsRecord(settings: Omit<UserScheduleSettings, "scope">, projectName: (projectId: string) => string, t: Translate, locale: Locale): DiffRecord {
  return {
    projectId: projectName(settings.projectId), targetId: settings.targetId, interval: cadence(settings.intervalSeconds, t, locale),
    retainCount: settings.retainCount, retainDays: settings.retainDays, enabled: t(settings.enabled ? "exports.on" : "exports.off"),
  };
}

// Results ---------------------------------------------------------------------------

/** Puts a fresh first page before the older results already loaded; without a common result the fresh page stands alone. */
export function mergeResults(known: ExportResults | null, fresh: ExportResults): ExportResults {
  const last = fresh.results.at(-1);
  const at = last === undefined || known === null ? -1 : known.results.findIndex(({ executionId }) => executionId === last.executionId);
  if (known === null || at < 0 || at === known.results.length - 1) return fresh;
  return { results: [...fresh.results, ...known.results.slice(at + 1)], nextCursor: known.nextCursor };
}

/** The next page after the loaded results. */
export function appendResults(known: ExportResults, older: ExportResults): ExportResults {
  const seen = new Set(known.results.map(({ executionId }) => executionId));
  return { results: [...known.results, ...older.results.filter(({ executionId }) => !seen.has(executionId))], nextCursor: older.nextCursor };
}

/**
 * Why the controller would refuse to open the file of `result`, as far as the overview tells: it obeys the operator's
 * rules and the caller's rights of today. `exportable` names the projects the session may export; it also holds archived
 * ones, which the overview leaves out although the operator may still allow them. The place of a file made by earlier
 * settings is unknown, so such a file is offered.
 */
export function contentRefused(result: UserExportResultDto, { policy, projects, targets, schedules }: ExportsOverview, exportable: ReadonlySet<string>): "off" | "project" | "target" | null {
  if (!policy.enabled) return "off";
  if (!exportable.has(result.projectId)) return "project";
  const schedule = schedules.find(({ scheduleId }) => scheduleId === result.scheduleId);
  // Without a project to export the overview names no place at all.
  return projects.length > 0 && schedule?.version === result.version && !targets.includes(schedule.targetId) ? "target" : null;
}

// The content of one export ---------------------------------------------------------

type Thread = ExportContent["threads"][number];
type Reply = ExportContent["replies"][number];
export interface FoundThread {
  /** Null for replies whose discussion is not in the export. */
  readonly thread: Thread | null;
  readonly replies: readonly Reply[];
  /** The replies the search found; all of them without a query. */
  readonly found: readonly Reply[];
}

export const searchWords = (query: string): string[] => [...new Set(query.toLowerCase().split(/\s+/).filter(word => word !== ""))];

/** Discussions, the latest first, whose title, body or replies hold every word of the query. */
export function searchContent({ threads, replies }: ExportContent, query: string): FoundThread[] {
  const words = searchWords(query);
  const holds = (...texts: string[]) => { const text = texts.join("\n").toLowerCase(); return words.every(word => text.includes(word)); };
  const under = new Map<string, Reply[]>();
  for (const reply of replies) under.set(reply.threadId, [...(under.get(reply.threadId) ?? []), reply]);
  const known = new Set(threads.map(({ id }) => id));
  const later = (a: { updatedAt: string }, b: { updatedAt: string }) => (a.updatedAt < b.updatedAt ? 1 : a.updatedAt > b.updatedAt ? -1 : 0);
  const orphans = replies.filter(({ threadId }) => !known.has(threadId));
  const all: { thread: Thread | null; replies: readonly Reply[] }[] = [...threads].sort(later).map(thread => ({ thread, replies: under.get(thread.id) ?? [] }));
  if (orphans.length > 0) all.push({ thread: null, replies: orphans });
  return all.flatMap(({ thread, replies: own }) => {
    const found = own.filter(({ body }) => holds(body));
    return found.length > 0 || (thread !== null && holds(thread.title, thread.body)) ? [{ thread, replies: own, found }] : [];
  });
}

export interface TextPart { readonly text: string; readonly hit: boolean }

/** The text cut at the words of a search. */
export function markWords(text: string, words: readonly string[]): TextPart[] {
  if (words.length === 0) return [{ text, hit: false }];
  const pattern = new RegExp(`(${[...words].sort((a, b) => b.length - a.length).map(word => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})`, "giu");
  // With one group `split` puts what matched at the odd places.
  return text.split(pattern).map((part, index) => ({ text: part, hit: index % 2 === 1 })).filter(part => part.text !== "");
}

/** `export-<project>-<date>.json`, from the characters every file system takes. */
export function exportFileName(projectName: string, dueAt: string): string {
  const project = projectName.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60) || "project";
  return `export-${project.toLowerCase()}-${dueAt.slice(0, 16).replace(/[-:]/g, "").replace("T", "-")}.json`;
}

// Texts -----------------------------------------------------------------------------

const ONE_UNIT: Readonly<Record<number, TranslationKey>> = Object.freeze({ 60: "exports.cadence.minute", [HOUR]: "exports.cadence.hour", [DAY]: "exports.cadence.day", [7 * DAY]: "exports.cadence.week" });

/** How often, as a sentence says it: "every day", "every 90 minutes". */
export const cadence = (seconds: number, t: Translate, locale: Locale): string =>
  t(ONE_UNIT[seconds] ?? "exports.cadence.other", { interval: formatInterval(locale, seconds, "long") });

/** A name for every schedule: its project alone, and what sets it apart where the project has more of them. */
export function scheduleNames(schedules: readonly UserScheduleDto[], projectName: (projectId: string) => string, t: Translate, locale: Locale): ReadonlyMap<string, string> {
  const names = new Map<string, string>();
  const taken = new Map<string, number>();
  for (const schedule of schedules) {
    const others = schedules.filter(({ scheduleId, projectId }) => projectId === schedule.projectId && scheduleId !== schedule.scheduleId);
    const name = [
      projectName(schedule.projectId),
      ...(others.length > 0 ? [cadence(schedule.intervalSeconds, t, locale)] : []),
      ...(others.some(({ targetId }) => targetId !== schedule.targetId) ? [t("exports.to", { target: schedule.targetId })] : []),
      ...(others.some(({ owner }) => !sameOwner(owner, schedule.owner)) ? [t("exports.ownerIs", { owner: ownerName(schedule.owner, t) })] : []),
    ].join(" · ");
    const times = (taken.get(name) ?? 0) + 1;
    taken.set(name, times);
    names.set(schedule.scheduleId, times === 1 ? name : `${name} (${times})`);
  }
  return names;
}

export const ownerName = (owner: UserScheduleDto["owner"], t: Translate): string => (owner.kind === "account" ? owner.accountId : t(`exports.owner.${owner.kind}`));

/** The time left until `at`, in the largest unit that says enough; null once it passed. */
export function formatUntil(locale: Locale, at: number, now: number): string | null {
  const minutes = Math.ceil((at - now) / 60_000);
  if (minutes <= 0) return null;
  const format = new Intl.RelativeTimeFormat(locale, { numeric: "always" });
  if (minutes < 60) return format.format(minutes, "minute");
  if (minutes < 48 * 60) return format.format(Math.round(minutes / 60), "hour");
  return format.format(Math.round(minutes / (24 * 60)), "day");
}

/** What happened to a suspended schedule, and what the user can do. */
export const SUSPENSION_KEYS = Object.freeze({
  owner_unavailable: { happened: "exports.suspended.ownerUnavailable", next: "exports.suspended.ownerUnavailable.next" },
  permission_lost: { happened: "exports.suspended.permissionLost", next: "exports.suspended.permissionLost.next" },
  project_unavailable: { happened: "exports.suspended.projectUnavailable", next: "exports.suspended.projectUnavailable.next" },
  restored: { happened: "exports.suspended.restored", next: "exports.suspended.restored.next" },
  upgraded: { happened: "exports.suspended.upgraded", next: "exports.suspended.upgraded.next" },
} as const satisfies Record<UserScheduleSuspension, { happened: TranslationKey; next: TranslationKey }>);

/** Why one export was refused, skipped or failed. */
export const RESULT_REASON_KEYS = Object.freeze({
  owner_unavailable: "exports.why.ownerUnavailable",
  permission_lost: "exports.why.permissionLost",
  project_unavailable: "exports.why.projectUnavailable",
  restored: "exports.why.restored",
  upgraded: "exports.why.upgraded",
  policy: "exports.why.policy",
  limit: "exports.why.limit",
  busy: "exports.why.busy",
  changed: "exports.why.changed",
  failed: "exports.why.failed",
  interrupted: "exports.why.interrupted",
  disabled: "exports.why.disabled",
  forbidden: "exports.why.forbidden",
} as const satisfies Record<UserExportReason, TranslationKey>);

export const FAULT_KEYS = Object.freeze({
  project: "exports.fault.project", target: "exports.fault.target", interval: "exports.fault.interval", retainCount: "exports.fault.retainCount", retainDays: "exports.fault.retainDays",
} as const satisfies Record<PolicyFault, TranslationKey>);

/** Explanations of the reasons the operations release. */
const REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  user_export_not_found: "exports.reason.notFound",
  schedule_owner_not_permitted: "exports.reason.ownerNotPermitted",
  user_backup_policy: "exports.reason.policy",
  user_backup_limit: "exports.reason.limit",
  user_backup_changed: "exports.reason.changed",
  user_backups_busy: "exports.reason.busy",
  user_backups_failed: "exports.reason.failed",
  user_backups_unavailable: "exports.reason.unavailable",
  invalid_user_backup_input: "exports.reason.invalidInput",
});
const explained = (reason: string | null) => (reason !== null && Object.hasOwn(REASON_KEYS, reason) ? REASON_KEYS[reason]! : null);

/** What a refused write says: its own reason alone where there is one, otherwise its kind and reason. `open`: an earlier attempt may still have worked. */
export function writeFailureText(kind: Exclude<FailureKind, "session">, reason: string | null, open: boolean, t: Translate): string {
  const own = explained(reason);
  if (open && kind !== "unknown" && kind !== "committed") return `${t(FAILURE_KEYS.unknown)} ${t(own ?? FAILURE_KEYS[kind])}`;
  if (own !== null && kind !== "unknown" && kind !== "committed") return t(own);
  const other = own ?? reasonKey(reason);
  return other === null ? t(FAILURE_KEYS[kind]) : `${t(FAILURE_KEYS[kind])} ${t(other)}`;
}

const READ_KEYS = Object.freeze({
  access: "exports.read.access", busy: "exports.read.busy", unavailable: "exports.read.unavailable", failed: "exports.read.failed",
} as const satisfies Record<ReadFailure, TranslationKey>);

/** Of the reads only the content of an export is refused by the operator's rules. */
export const readFailureText = (failure: ReadFailure, reason: string | null, t: Translate): string =>
  t(reason === "user_backup_policy" ? "exports.reason.policyContent" : explained(reason) ?? READ_KEYS[failure]);
