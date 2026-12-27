"use client";

import { CircleAlert, CircleCheck, CircleSlash, Hourglass, LoaderCircle, type LucideIcon } from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";

import { CopyButton } from "@/components/copy-button";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { BackupJobDto } from "@/shared/contracts/backup-results";
import { formatElapsed } from "./backup-model";
import { copyAge } from "./backup-texts";

/** When a copy was taken, as people name it. */
export function useMoment(): (at: string | null) => string {
  const { t, locale } = useI18n();
  return at => (at === null ? t("backups.undated") : new Date(at).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }));
}

/** The date of a copy with its age beside it; the hour alone where the day stands above it. */
export function CopyDate({ at, now, hour = false, className }: { at: string | null; now: number; hour?: boolean; className?: string }) {
  const { locale } = useI18n();
  const moment = useMoment();
  return (
    <span className={cn("inline-flex min-w-0 flex-wrap items-baseline gap-x-2 font-sans", className)}>
      <time dateTime={at ?? undefined} className="font-medium tabular-nums">{hour && at !== null ? new Date(at).toLocaleTimeString(locale, { timeStyle: "short" }) : moment(at)}</time>
      {at !== null && <span className="text-sm font-normal text-muted-foreground">{copyAge(locale, at, now)}</span>}
    </span>
  );
}

/** Counts up every second. Hidden from live regions, which would read each of them. */
export function Elapsed({ since, className }: { since: number; className?: string }) {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, []);
  return <span aria-hidden className={cn("font-mono text-xs text-muted-foreground tabular-nums", className)} data-elapsed>{formatElapsed(now - since)}</span>;
}

/** A command for the operator of the host. Capitals in it stand for what the operator fills in. */
export function Command({ value, label, className, children }: {
  value: string;
  label?: string;
  className?: string;
  /** Shown in place of the plain text, for a value with marked parts. */
  children?: ReactNode;
}) {
  const { t } = useI18n();
  return (
    <div className={cn("flex min-w-0 items-start gap-1 rounded-md bg-muted px-3 py-1.5", className)}>
      <code className="min-w-0 flex-1 text-xs leading-6 wrap-anywhere">{children ?? value}</code>
      <CopyButton value={value} label={label ?? t("backups.copyCommand")} />
    </div>
  );
}

const JOBS = {
  queued: { icon: Hourglass, key: "backups.state.queued", className: "text-muted-foreground" },
  running: { icon: LoaderCircle, key: "backups.state.running", className: "text-foreground [&>svg]:animate-spin motion-reduce:[&>svg]:animate-none" },
  succeeded: { icon: CircleCheck, key: "backups.state.succeeded", className: "text-success-foreground" },
  failed: { icon: CircleAlert, key: "backups.state.failed", className: "text-destructive" },
  interrupted: { icon: CircleSlash, key: "backups.state.interrupted", className: "text-warning-foreground" },
} as const satisfies Record<BackupJobDto["state"], { icon: LucideIcon; key: TranslationKey; className: string }>;

export function JobState({ state }: { state: BackupJobDto["state"] }) {
  const { t } = useI18n();
  const { icon, key, className } = JOBS[state];
  return <State icon={icon} className={className}>{t(key)}</State>;
}

/** A state in a word, its icon and its colour. */
export function State({ icon: Icon, className, children }: { icon: LucideIcon; className?: string; children: ReactNode }) {
  return <span className={cn("inline-flex min-w-0 items-center gap-1.5 text-sm font-medium", className)}><Icon aria-hidden className="size-4 shrink-0" />{children}</span>;
}

/** Where the view puts the focus. */
export const PLACES = Object.freeze({
  create: "[data-backup-create]",
  heading: "[data-restore-heading]",
  tab: (id: string) => `[data-backup-tab="${id}"]`,
  day: (start: number) => `[data-backup-day="${start}"]`,
  dayClear: "[data-backup-day-clear]",
  copy: (id: string) => `[data-backup-row="${CSS.escape(id)}"] [data-backup-open]`,
  transfer: (id: string) => `[data-backup-transfer="${CSS.escape(id)}"] button:not(:disabled)`,
});
