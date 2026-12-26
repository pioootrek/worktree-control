import { formatAge } from "@/components/view-state";
import { FAILURE_KEYS, reasonKey, type FailureKind, type ReadFailure } from "@/features/projects/project-management-model";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import type { Locale, Translate, TranslationKey } from "@/i18n/messages";
import type { BackupJobDto } from "@/shared/contracts/backup-results";
import type { BackupLimit } from "@/shared/contracts/backups";
import { dayOf, limitInBytes, type Transfer } from "./backup-model";
import type { RequestKind } from "./saved-request";
import type { OpenRequest } from "./use-tracked";

const DAY_MS = 24 * 3_600_000;
/** The age of a copy: hours within a day, then calendar days, so that "yesterday" is the day the calendar and the headings of the list call so. */
export function copyAge(locale: Locale, at: string, now: number): string {
  const taken = Date.parse(at);
  if (now - taken < DAY_MS) return formatAge(locale, taken, now);
  // Rounded, because a day has an hour more or less when the clocks change.
  const days = Math.round((dayOf(new Date(now).toISOString())! - dayOf(at)!) / DAY_MS);
  return new Intl.RelativeTimeFormat(locale, { numeric: "auto" }).format(-Math.max(1, days), "day");
}

/** What the controller's fixed reasons about the backups mean: what happened and what to do. */

const LIMIT_KEYS = Object.freeze({
  catalog_bytes: "backups.limit.catalogBytes",
  filesystem_space: "backups.limit.filesystemSpace",
  snapshot_bytes: "backups.limit.snapshotBytes",
  queue: "backups.limit.queue",
  manual_history: "backups.limit.manualHistory",
  service_history: "backups.limit.serviceHistory",
  catalog_scan: "backups.limit.catalogScan",
  catalog_entries: "backups.limit.catalogEntries",
} as const satisfies Record<BackupLimit["reason"], TranslationKey>);

const REASON_KEYS: Readonly<Record<string, TranslationKey>> = Object.freeze({
  backup_forbidden: "backups.reason.forbidden",
  permission_denied: "backups.reason.forbidden",
  backup_busy: "backups.reason.busy",
  request_in_progress: "backups.reason.inProgress",
  backup_limit: "backups.limit.unknown",
  // A refusal names the limit without its numbers.
  backup_limit_catalog_bytes: "backups.refused.catalogBytes",
  backup_limit_filesystem_space: "backups.refused.filesystemSpace",
  backup_limit_snapshot_bytes: "backups.refused.snapshotBytes",
  backup_limit_queue: "backups.refused.queue",
  backup_limit_manual_history: "backups.refused.manualHistory",
  backup_limit_service_history: "backups.refused.manualHistory",
  backup_limit_catalog_scan: "backups.refused.catalogEntries",
  backup_limit_catalog_entries: "backups.refused.catalogEntries",
  backup_limit_restore_history: "backups.reason.restoreHistory",
  backup_invalid: "backups.reason.invalid",
  backup_failed: "backups.reason.failed",
  backup_not_found: "backups.reason.notFound",
  backup_destination_not_configured: "backups.reason.noDestination",
  backup_request_conflict: "backups.reason.requestConflict",
  idempotency_conflict: "backups.reason.requestConflict",
  backup_changed: "backups.reason.changed",
  backup_policy: "backups.reason.policy",
  backup_offline_required: "backups.reason.offline",
  backup_path_not_permitted: "backups.reason.offline",
  remote_backup_not_configured: "backups.reason.noRemote",
  backups_unavailable: "backups.reason.unavailable",
  invalid_backup_input: "backups.reason.invalidInput",
  invalid_backup_result: "backups.reason.invalidResult",
});
const explained = (reason: string | null): TranslationKey | null => (reason !== null && Object.hasOwn(REASON_KEYS, reason) ? REASON_KEYS[reason]! : null);

const READ_KEYS = Object.freeze({
  access: "backups.read.access", busy: "backups.read.busy", unavailable: "backups.read.unavailable", failed: "backups.read.failed",
} as const satisfies Record<ReadFailure, TranslationKey>);

export const readFailureText = (failure: ReadFailure, reason: string | null, t: Translate): string => t(explained(reason) ?? READ_KEYS[failure]);

/** What a refused write says: its own reason where there is one, otherwise its kind and reason. `open`: it may have worked all the same. */
export function writeFailureText(kind: Exclude<FailureKind, "session">, reason: string | null, open: boolean, t: Translate): string {
  if (open) return t("backups.open");
  const own = explained(reason);
  if (own !== null) return t(own);
  const other = reasonKey(reason);
  return other === null ? t(FAILURE_KEYS[kind]) : `${t(FAILURE_KEYS[kind])} ${t(other)}`;
}

const OPEN_KEYS = Object.freeze({
  create: { asking: "backups.open.asking", missing: "backups.create.missingHint", absent: "backups.create.absentHint", silent: "backups.open.silent" },
  restore: { asking: "backups.open.asking", missing: "backups.restore.missingHint", absent: "backups.restore.absentHint", silent: "backups.restore.openSilent" },
} as const satisfies Record<RequestKind, Record<Exclude<OpenRequest["answer"], "unclear">, TranslationKey>>);

/** What is known of a request whose answer was lost, and what goes on. */
export function openText(kind: RequestKind, { answer, trouble, refusal, spent }: OpenRequest, t: Translate): string {
  const now = answer === "unclear" ? [t("backups.open.unclear"), trouble].filter(Boolean).join(" ") : t(answer === "absent" && spent ? "backups.open.spent" : OPEN_KEYS[kind][answer]);
  return refusal === null ? now : `${t("backups.open.refused", { reason: refusal })} ${now}`;
}

/** Which limit stopped a copy, with what it needed and had. */
export function limitText(limit: BackupLimit, t: Translate, locale: Locale): string {
  const value = (amount: number) => (limitInBytes(limit) ? formatBytes(amount) ?? String(amount) : amount.toLocaleString(locale));
  return t(LIMIT_KEYS[limit.reason], { current: value(limit.current), required: value(limit.required), maximum: value(limit.maximum) });
}

/** Why a copy was not made; null for one that was, or that is still on its way. */
export function jobFailureText({ error, limit }: Pick<BackupJobDto, "error" | "limit">, t: Translate, locale: Locale): string | null {
  if (error === null) return null;
  if (error === "backup_limit") return limit ? limitText(limit, t, locale) : t("backups.limit.unknown");
  return t(error === "backup_interrupted" ? "backups.error.interrupted" : "backups.error.failed");
}

export const TRANSFER_ERROR_KEYS = Object.freeze({
  remote_failed: "backups.transfer.error.failed", remote_interrupted: "backups.transfer.error.interrupted", remote_inventory_changed: "backups.transfer.error.inventory",
} as const satisfies Record<NonNullable<Transfer["error"]>, TranslationKey>);
