import type { VerdictTone } from "@/components/verdict";
import type { Locale } from "@/i18n/messages";
import type { BackupCopyDto, BackupResult } from "@/shared/contracts/backup-results";

export type BackupEntry = BackupCopyDto;
export type BackupOverview = BackupResult<"backup.overview">;

/** The newest copy that this version can restore and that passed its verification. */
export function lastGoodCopy(copies: readonly BackupEntry[]): (BackupEntry & { createdAt: string }) | null {
  let newest: (BackupEntry & { createdAt: string }) | null = null;
  for (const copy of copies) {
    if (copy.createdAt === null || copy.compatibility !== "supported" || copy.verification !== "verified") continue;
    if (!newest || Date.parse(copy.createdAt) > Date.parse(newest.createdAt)) newest = { ...copy, createdAt: copy.createdAt };
  }
  return newest;
}

export interface BackupVerdict {
  tone: VerdictTone;
  text: "good" | "scheduleFailed" | "late" | "unverified" | "none";
}

export function backupVerdict({ copies, policy, schedule }: BackupOverview, now: number): BackupVerdict {
  const good = lastGoodCopy(copies);
  if (!good) return { tone: "problem", text: copies.length > 0 ? "unverified" : "none" };
  const attempt = schedule.lastOperation?.state;
  if (schedule.error !== null || attempt === "failed" || attempt === "interrupted") return { tone: "attention", text: "scheduleFailed" };
  // One missed term can be a queue or a running copy; two mean that the schedule does not work.
  if (policy.intervalSeconds !== null && now - Date.parse(good.createdAt) > 2 * policy.intervalSeconds * 1_000) return { tone: "attention", text: "late" };
  return { tone: "good", text: "good" };
}

export type CopyFilter = "all" | "restorable" | "problem";

export function filterCopies(copies: readonly BackupEntry[], filter: CopyFilter): readonly BackupEntry[] {
  if (filter === "restorable") return copies.filter(copy => copy.compatibility === "supported");
  if (filter === "problem") return copies.filter(copy => copy.compatibility !== "supported" || copy.verification !== "verified");
  return copies;
}

const UNITS = [["day", 86_400], ["hour", 3_600], ["minute", 60], ["second", 1]] as const;

/** An interval in the largest unit that keeps it whole, for example "6 hr" or "90 min", or in full words. */
export function formatInterval(locale: Locale, seconds: number, unitDisplay: "short" | "long" = "short"): string {
  const [unit, size] = UNITS.find(([, length]) => seconds >= length && seconds % length === 0) ?? UNITS[3];
  return new Intl.NumberFormat(locale, { style: "unit", unit, unitDisplay }).format(seconds / size);
}
