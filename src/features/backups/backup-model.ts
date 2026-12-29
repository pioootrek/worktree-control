import type { VerdictTone } from "@/components/verdict";
import type { SessionDescription } from "@/features/projects/project-reads-client";
import type { Locale } from "@/i18n/messages";
import type { BackupCopyDto, BackupJobDto, BackupResult, RestoreJobDto } from "@/shared/contracts/backup-results";
import { isMaintenanceBackupId, type BackupLimit } from "@/shared/contracts/backups";

/** The installation backups without React: whether the data are safe, what needs the user, and when to read again. */

export type BackupEntry = BackupCopyDto;
export type BackupOverview = BackupResult<"backup.overview">;
export type RemoteStatus = BackupResult<"backup.remote_status">;
export type Transfer = RemoteStatus["transfers"][number];
type DatedEntry = BackupEntry & { createdAt: string };

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// The copies ------------------------------------------------------------------------

/** A copy this version can restore and that passed its verification. */
const good = (copy: BackupEntry): copy is DatedEntry => copy.createdAt !== null && copy.compatibility === "supported" && copy.verification === "verified";

export const goodCopies = (copies: readonly BackupEntry[]): readonly DatedEntry[] => copies.filter(good);

/** The newest good copy. */
export const lastGoodCopy = (copies: readonly BackupEntry[]): DatedEntry | null =>
  goodCopies(copies).reduce<DatedEntry | null>((newest, copy) => (newest === null || Date.parse(copy.createdAt) > Date.parse(newest.createdAt) ? copy : newest), null);

export type CopyFilter = "all" | "restorable" | "offHost" | "problem";

/** The copies whose transfer the repository confirmed, of the transfers the controller lists. */
export const offHostCopies = (remote: RemoteStatus | null): ReadonlySet<string> =>
  new Set(remote === null ? [] : [...remote.transfers.filter(({ state }) => state === "confirmed").map(({ backupId }) => backupId), ...(remote.lastConfirmed ? [remote.lastConfirmed.backupId] : [])]);

export function filterCopies(copies: readonly BackupEntry[], filter: CopyFilter, offHost: ReadonlySet<string> = new Set()): readonly BackupEntry[] {
  if (filter === "restorable") return copies.filter(copy => copy.compatibility === "supported");
  if (filter === "offHost") return copies.filter(copy => offHost.has(copy.id));
  if (filter === "problem") return copies.filter(copy => copy.compatibility !== "supported" || copy.verification !== "verified");
  return copies;
}

/** What a maintenance backup was taken before; null for an ordinary copy. */
export function takenBefore(id: string): "migration" | "establishment" | "upgrade" | "projectIdRepair" | null {
  if (!isMaintenanceBackupId(id)) return null;
  if (id.startsWith("pre-project-id-repair")) return "projectIdRepair";
  return id.startsWith("pre-migration") ? "migration" : id.startsWith("pre-establishment") ? "establishment" : "upgrade";
}

/** The start of the day a copy was taken, in the browser's time zone; null for an undated one. */
export function dayOf(at: string | null): number | null {
  if (at === null) return null;
  const taken = new Date(at);
  return new Date(taken.getFullYear(), taken.getMonth(), taken.getDate()).getTime();
}

/** The copies by the day they were taken, in the order they are listed. */
export function byDay(copies: readonly BackupEntry[]): { day: number | null; copies: BackupEntry[] }[] {
  const days = new Map<number | null, BackupEntry[]>();
  for (const copy of copies) {
    const day = dayOf(copy.createdAt);
    const taken = days.get(day);
    if (taken) taken.push(copy); else days.set(day, [copy]);
  }
  return [...days].map(([day, taken]) => ({ day, copies: taken }));
}

export const usedBytes = (copies: readonly BackupEntry[]): number => copies.reduce((sum, { sizeBytes }) => sum + (sizeBytes ?? 0), 0);

/** One day of the recent past, in the browser's time zone. */
export interface RecoveryDay { start: number; good: number; other: number }

/** How many copies each of the last `days` days left, oldest first: a day without a good one cannot be returned to. */
export function recoveryDays(copies: readonly BackupEntry[], now: number, days = 14): RecoveryDay[] {
  const today = new Date(now);
  const start = (back: number) => new Date(today.getFullYear(), today.getMonth(), today.getDate() - back).getTime();
  return Array.from({ length: days }, (_, index) => {
    const from = start(days - 1 - index);
    const to = start(days - 2 - index);
    const taken = copies.filter(({ createdAt }) => createdAt !== null && Date.parse(createdAt) >= from && Date.parse(createdAt) < to);
    const usable = taken.filter(good).length;
    return { start: from, good: usable, other: taken.length - usable };
  });
}

// What needs the user -----------------------------------------------------------------

/** Without a schedule a copy this old is worth a reminder. */
const MANUAL_REST_MS = 7 * DAY_MS;
/** The newest copy off the host may be this much older than the newest one here before it needs the user. */
const REMOTE_REST_MS = DAY_MS;

export type Need =
  | { id: "none" | "unusable" | "late" | "manualOnly" | "retention" | "remoteBehind" | "remoteFull" }
  /** The last scheduled copy failed or was not even accepted. */
  | { id: "schedule"; job: Pick<BackupJobDto, "error" | "limit"> }
  /** The next copy will not fit in what the operator allows. */
  | { id: "space"; free: number; next: number }
  | { id: "remoteFailed"; count: number };

/** What needs the user, the worst first. `remote` is null while it could not be read. */
export function needs({ copies, policy, schedule }: BackupOverview, remote: RemoteStatus | null, now: number): Need[] {
  const found: Need[] = [];
  const last = lastGoodCopy(copies);
  const scheduled = policy.intervalSeconds !== null;
  const age = last ? now - Date.parse(last.createdAt) : 0;
  if (!last) found.push({ id: copies.length > 0 ? "unusable" : "none" });
  const attempt = schedule.lastOperation;
  if (scheduled && schedule.error !== null) found.push({ id: "schedule", job: { error: schedule.error, ...(schedule.limit ? { limit: schedule.limit } : {}) } });
  else if (scheduled && (attempt?.state === "failed" || attempt?.state === "interrupted")) found.push({ id: "schedule", job: attempt });
  // One missed term can be a queue or a running copy; two mean that the schedule does not work.
  else if (last && scheduled && age > 2 * policy.intervalSeconds! * 1_000) found.push({ id: "late" });
  else if (last && !scheduled && age > MANUAL_REST_MS) found.push({ id: "manualOnly" });
  const free = Math.max(0, policy.maxBytes - usedBytes(copies));
  if (last?.sizeBytes && free < last.sizeBytes) found.push({ id: "space", free, next: last.sizeBytes });
  if (scheduled && schedule.retention === "failed") found.push({ id: "retention" });
  if (remote?.enabled) {
    const count = remote.transfers.filter(({ state }) => state === "failed").length;
    if (count > 0) found.push({ id: "remoteFailed", count });
    if (remote.error === "remote_limit") found.push({ id: "remoteFull" });
    else if (count === 0 && last && Date.parse(last.createdAt) - (remote.lastConfirmed ? Date.parse(remote.lastConfirmed.dataAt) : 0) > REMOTE_REST_MS && now - Date.parse(last.createdAt) > HOUR_MS) found.push({ id: "remoteBehind" });
  }
  return found;
}

export interface BackupVerdict {
  tone: VerdictTone;
  /** `offHost`: the newest good copy is confirmed off this host; `local`: no transfer is set up; `sending`: the transfer is on its way or unread. */
  text: "none" | "unusable" | "attention" | "offHost" | "local" | "sending" | "reading" | "unread";
}

/**
 * Whether the copies keep the data safe. Good is said only of what the last reads brought: `remoteUnread` when the
 * transfers could not be read, whatever is left of an earlier read, and `stale` when the copies themselves could not.
 */
export function backupVerdict(overview: BackupOverview, remote: RemoteStatus | null, now: number, { stale = false, remoteUnread = false }: { stale?: boolean; remoteUnread?: boolean } = {}): BackupVerdict {
  const last = lastGoodCopy(overview.copies);
  if (!last) return { tone: "problem", text: overview.copies.length > 0 ? "unusable" : "none" };
  if (needs(overview, remote, now).length > 0) return { tone: "attention", text: "attention" };
  if (remoteUnread) return { tone: "unknown", text: "unread" };
  if (remote === null) return { tone: "unknown", text: "reading" };
  const tone = stale ? "unknown" : "good";
  if (!remote.enabled) return { tone, text: "local" };
  return { tone, text: offHostCopies(remote).has(last.id) ? "offHost" : "sending" };
}

// What goes on, and when to read again --------------------------------------------------

export const working = ({ state }: Pick<BackupJobDto, "state">): boolean => state === "queued" || state === "running";
/** How long the last copy took that was made; null when none is listed. */
export function lastDuration(jobs: readonly BackupJobDto[]): number | null {
  const last = jobs.find(({ state, finishedAt }) => state === "succeeded" && finishedAt !== null);
  return last ? Math.max(0, Date.parse(last.finishedAt!) - Date.parse(last.createdAt)) : null;
}
/** A transfer that runs, or that starts by itself any moment. */
export const sending = ({ state, nextAt }: Transfer, now: number): boolean => state === "running" || (state === "pending" && (nextAt === null || nextAt <= now));

/** A restore that will not change any more. */
export const restoreEnded = ({ state }: Pick<RestoreJobDto, "state">): boolean => state === "verified" || state === "failed" || state === "interrupted";

/** Whether the transfers show that the controller accepted a re-upload (`generation` null) or a retry, or that there is nothing left to retry. */
export function settles(remote: RemoteStatus | null, { backupId, generation }: { backupId: string; generation: number | null }): boolean {
  const transfer = remote?.transfers.find(entry => entry.backupId === backupId);
  return transfer !== undefined && (transfer.retryGeneration >= (generation ?? 0) || transfer.state === "confirmed");
}

/** The copies that could be sent to the repository in use, once an earlier one holds a receipt of them; the controller alone knows which do. */
export function reuploadable(copies: readonly BackupEntry[], remote: RemoteStatus): readonly BackupEntry[] {
  if (!remote.enabled || !remote.archives.some(({ receipts }) => receipts > 0)) return [];
  const known = new Set(remote.transfers.map(({ backupId }) => backupId));
  return copies.filter(({ id, compatibility }) => compatibility === "supported" && !known.has(id) && takenBefore(id) === null);
}

/** How long the controller answers a key with its first answer; under an older one the same request would be a new one. */
const KEY_LIFE_MS = 24 * 3_600_000;
/** Whether a request may be sent again under its key. */
export const repeatable = ({ sentAt }: { sentAt: number }, now: number): boolean => now - sentAt < KEY_LIFE_MS;

const POLL_FIRST_MS = 3_000;
const POLL_MAX_MS = 60_000;
/** The longest pause: a read in between costs little, and the next one is counted anew from its answer. */
const TIMER_MAX_MS = DAY_MS;

/** The pause before the next of a row of reads nobody asked for. */
export const slowing = (attempt: number): number => Math.min(POLL_FIRST_MS * 2 ** attempt, POLL_MAX_MS);

/** Something runs or is due: this changes by itself soon. */
export function inMotion({ operations, policy, schedule }: BackupOverview, remote: RemoteStatus | null, now: number): boolean {
  return operations.some(working) || (policy.intervalSeconds !== null && schedule.nextAt !== null && Date.parse(schedule.nextAt) <= now)
    || (remote?.enabled === true && remote.transfers.some(transfer => sending(transfer, now)));
}

/**
 * How long until the state is read again without the user: soon and ever slower while something runs or is due
 * (`attempt` counts these reads), right after the next copy or transfer otherwise, and not at all when nothing will run.
 */
export function nextReadIn(overview: BackupOverview, remote: RemoteStatus | null, now: number, attempt: number): number | null {
  if (inMotion(overview, remote, now)) return slowing(attempt);
  const terms = [
    ...(overview.policy.intervalSeconds !== null && overview.schedule.nextAt !== null ? [Date.parse(overview.schedule.nextAt)] : []),
    ...(remote?.enabled ? remote.transfers.flatMap(({ state, nextAt }) => (state === "pending" && nextAt !== null ? [nextAt] : [])) : []),
  ];
  return terms.length === 0 ? null : Math.min(Math.max(0, Math.min(...terms) - now) + 2_000, TIMER_MAX_MS);
}

// The operator's side ---------------------------------------------------------------------

export type WayBackStep = { id: "stop" | "inspect" | "resume" | "upgradeInspect" | "upgrade" | "token" | "accounts" | "account" | "admin" | "recover" | "start"; command: string };
export type SessionMode = SessionDescription["mode"];

/**
 * The commands that bring the controller back after a restore, in the order of the README. What the operator reads from a
 * command stands in capitals. Lifting the fence always leaves the upgrade pending, and it goes before any credential. An
 * account installation opens with its people locked out and without roles, so one of them gets both back first: one the
 * copy holds, which the account on screen may be younger than.
 */
export function wayBack(mode: SessionMode): WayBackStep[] {
  return [
    { id: "stop", command: "worktree-control service stop" },
    { id: "inspect", command: "worktree-control auth fence inspect" },
    { id: "resume", command: `worktree-control auth fence resume --expect PREFLIGHT --mode ${mode}` },
    { id: "upgradeInspect", command: "worktree-control upgrade inspect" },
    { id: "upgrade", command: "worktree-control upgrade apply --expect PLAN_HASH --backup-dir DIRECTORY" },
    ...(mode === "token" ? [{ id: "token" as const, command: "worktree-control auth token generate" }] : []),
    ...(mode === "better-auth" ? [
      { id: "accounts" as const, command: "worktree-control account list" },
      { id: "account" as const, command: "worktree-control account get ACCOUNT_ID" },
      { id: "admin" as const, command: "worktree-control admin-role grant ACCOUNT_ID --expected-revision REVISION" },
      { id: "recover" as const, command: "worktree-control account recover ACCOUNT_ID --input-file FILE" },
    ] : []),
    { id: "start", command: "worktree-control service start" },
  ];
}

/** The policy as the options of `start` and `service install`, as far as the controller tells it. */
export function policyOptions({ intervalSeconds, retainCount, retainDays, maxBytes, timeoutSeconds, queueLimit, networkActions }: BackupOverview["policy"]): string {
  return [
    ...(intervalSeconds === null ? [] : [`--backup-interval-seconds ${intervalSeconds}`]), `--backup-retain-count ${retainCount}`, `--backup-retain-days ${retainDays}`, `--backup-max-bytes ${maxBytes}`,
    `--backup-timeout-seconds ${timeoutSeconds}`, `--backup-queue-limit ${queueLimit}`, `--backup-ui-actions ${networkActions.length === 0 ? "none" : networkActions.join(",")}`,
  ].join(" ");
}

/** The room a refused copy needed and had: bytes for space, otherwise counts. */
export const limitInBytes = ({ reason }: BackupLimit): boolean => reason === "catalog_bytes" || reason === "filesystem_space" || reason === "snapshot_bytes";

const UNITS = [["day", 86_400], ["hour", 3_600], ["minute", 60], ["second", 1]] as const;

/** The form a counted noun takes: "one", "few" as in Polish for 2 to 4, or "many" for the rest. */
export function countForm(locale: Locale, count: number): "one" | "few" | "many" {
  const form = new Intl.PluralRules(locale).select(count);
  return form === "one" || form === "few" ? form : "many";
}

/** An interval in the largest unit that keeps it whole, for example "6 hr" or "90 min", or in full words. */
export function formatInterval(locale: Locale, seconds: number, unitDisplay: "short" | "long" = "short"): string {
  const [unit, size] = UNITS.find(([, length]) => seconds >= length && seconds % length === 0) ?? UNITS[3];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay }).format(seconds / size);
}

/** How long something took or has been running, to the second below an hour. */
export function formatElapsed(ms: number): string {
  const seconds = Math.max(0, Math.floor(ms / 1_000));
  const [h, m, s] = [Math.floor(seconds / 3_600), Math.floor(seconds / 60) % 60, seconds % 60];
  const two = (value: number) => String(value).padStart(2, "0");
  return h > 0 ? `${h}:${two(m)}:${two(s)}` : `${m}:${two(s)}`;
}
