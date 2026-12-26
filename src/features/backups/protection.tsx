"use client";

import { CalendarClock, ChevronRight, CloudUpload, HardDrive, TriangleAlert, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatAge } from "@/components/view-state";
import { cadence, formatUntil } from "@/features/exports/exports-model";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { lastGoodCopy, offHostCopies, recoveryDays, sending, usedBytes, type BackupOverview, type Need, type RecoveryDay, type RemoteStatus } from "./backup-model";

type Tone = "good" | "attention" | "idle";
const DISCS: Record<Tone, string> = {
  good: "bg-success text-success-foreground", attention: "bg-warning text-warning-foreground", idle: "bg-muted text-muted-foreground",
};

/** How the data get to safety, from left to right: the schedule makes a copy here, and a transfer takes it off this host. */
export function Protection({ overview, remote, unread, found, now }: {
  overview: BackupOverview;
  remote: RemoteStatus | null;
  /** The transfers could not be read. */
  unread: boolean;
  /** What needs the user. */
  found: readonly Need[];
  now: number;
}) {
  const { t, locale } = useI18n();
  const { copies, policy, schedule } = overview;
  const has = (...ids: Need["id"][]) => found.some(({ id }) => ids.includes(id));
  const last = lastGoodCopy(copies);
  const used = usedBytes(copies);
  const share = policy.maxBytes > 0 ? Math.min(1, used / policy.maxBytes) : 1;
  const next = schedule.nextAt === null ? null : Date.parse(schedule.nextAt);
  const moment = (at: number) => new Date(at).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
  const confirmed = remote?.lastConfirmed ?? null;
  const onWay = remote?.enabled ? remote.transfers.filter(transfer => sending(transfer, now) || transfer.state === "pending").length : 0;

  return (
    <section aria-label={t("backups.protection")} className="@container min-w-0 overflow-hidden rounded-xl border bg-card" data-backup-protection>
      <ol className="grid divide-y @2xl:grid-cols-3 @2xl:divide-x @2xl:divide-y-0">
        <Layer id="schedule" icon={CalendarClock} title={t("backups.layer.schedule")} tone={policy.intervalSeconds === null ? "idle" : has("schedule", "late") ? "attention" : "good"}
          value={policy.intervalSeconds === null ? t("backups.layer.manual") : <span className="inline-block first-letter:uppercase">{cadence(policy.intervalSeconds, t, locale)}</span>}
          detail={policy.intervalSeconds === null ? t("backups.layer.manualHint") : next === null ? t("backups.layer.noNext") : t("backups.layer.next", { when: formatUntil(locale, next, now) ?? t("backups.layer.anyMoment") })} />
        <Layer id="local" icon={HardDrive} title={t("backups.layer.local")} tone={last === null || has("late", "manualOnly", "space", "schedule") ? "attention" : "good"} linked
          value={last ? <time dateTime={last.createdAt}>{formatAge(locale, Date.parse(last.createdAt), now)}</time> : t("backups.layer.noCopy")}
          detail={last ? moment(Date.parse(last.createdAt)) : t("backups.layer.noCopyHint")}>
          <div className="mt-2 grid gap-1">
            <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted"><div className={cn("h-full min-w-1 rounded-full", has("space") ? "bg-warning-foreground" : "bg-success-foreground")} style={{ width: `${share * 100}%` }} /></div>
            <p className="text-xs text-muted-foreground tabular-nums">{t("backups.layer.room", { count: copies.length.toLocaleString(locale), size: formatBytes(used) ?? "", budget: formatBytes(policy.maxBytes) ?? "" })}</p>
          </div>
        </Layer>
        <Layer id="offHost" icon={CloudUpload} title={t("backups.layer.offHost")} tone={remote === null || !remote.enabled ? "idle" : confirmed === null || has("remoteFailed", "remoteBehind", "remoteFull") ? "attention" : "good"} linked
          value={remote === null ? t(unread ? "backups.layer.unread" : "backups.layer.reading") : !remote.enabled ? t("backups.layer.onlyHere") : confirmed ? <time dateTime={confirmed.dataAt}>{formatAge(locale, Date.parse(confirmed.dataAt), now)}</time> : t("backups.layer.nothingYet")}
          detail={remote === null ? unread ? t("backups.layer.unreadHint") : null : !remote.enabled ? t("backups.layer.onlyHereHint")
            : [...(confirmed ? [offHostCopies(remote).has(last?.id ?? "") ? t("backups.layer.newestIsOff") : moment(Date.parse(confirmed.dataAt))] : []), ...(onWay > 0 ? [t("backups.layer.onWay", { count: onWay })] : [])].join(" · ")} />
      </ol>
      {copies.length > 0 && <RecoveryDays days={recoveryDays(copies, now)} />}
    </section>
  );
}

function Layer({ id, icon: Icon, title, tone, value, detail, linked = false, children }: {
  id: string;
  icon: LucideIcon;
  title: string;
  tone: Tone;
  value: ReactNode;
  detail: ReactNode;
  /** Follows the layer before it. */
  linked?: boolean;
  children?: ReactNode;
}) {
  return (
    <li className="relative flex min-w-0 gap-3 p-4" data-backup-layer={id} data-tone={tone}>
      {linked && <span aria-hidden className="absolute top-6 left-0 hidden size-5 -translate-x-1/2 place-items-center rounded-full border bg-card text-muted-foreground @2xl:grid"><ChevronRight className="size-3" /></span>}
      <span aria-hidden className={cn("grid size-9 shrink-0 place-items-center rounded-full", DISCS[tone])}>{tone === "attention" ? <TriangleAlert className="size-4.5" /> : <Icon className="size-4.5" />}</span>
      <div className="min-w-0 flex-1">
        <h2 className="text-xs text-muted-foreground">{title}</h2>
        <p className="text-lg leading-6 font-semibold text-pretty">{value}</p>
        {detail && <p className="mt-0.5 text-xs text-pretty text-muted-foreground">{detail}</p>}
        {children}
      </div>
    </li>
  );
}

/** One cell a day: whether there is a copy of that day to return to. The figure in it says how many, so the colour is not alone. */
function RecoveryDays({ days }: { days: readonly RecoveryDay[] }) {
  const { t, locale } = useI18n();
  const covered = days.filter(({ good }) => good > 0).length;
  const name = (start: number) => new Date(start).toLocaleDateString(locale, { day: "numeric", month: "short" });
  const said = ({ good, other }: RecoveryDay) => (good > 0 ? t("backups.days.good", { count: good }) : other > 0 ? t("backups.days.other", { count: other }) : t("backups.days.none"));
  return (
    <div className="grid gap-2 border-t px-4 py-3" data-backup-days>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <h2 className="text-xs font-medium">{t("backups.days")}</h2>
        <p className="text-xs text-muted-foreground tabular-nums">{t("backups.days.covered", { count: covered, days: days.length })}</p>
      </div>
      <ol className="grid grid-cols-7 gap-1 @3xs:grid-cols-14">
        {days.map(day => {
          const { start, good, other } = day;
          return (
            <li key={start} data-day={good > 0 ? "good" : other > 0 ? "other" : "none"}>
              <Tooltip>
                <TooltipTrigger asChild>
                  <span className={cn("grid h-7 place-items-center rounded-sm text-xs font-medium tabular-nums",
                    good > 0 ? "bg-success-foreground/15 text-success-foreground" : other > 0 ? "border border-warning-foreground/40 bg-warning text-warning-foreground" : "border border-dashed text-muted-foreground")}>
                    <span className="sr-only">{name(start)}: {said(day)}</span>
                    <span aria-hidden>{good > 0 ? good : other > 0 ? "!" : "–"}</span>
                  </span>
                </TooltipTrigger>
                <TooltipContent>{name(start)}: {said(day)}</TooltipContent>
              </Tooltip>
            </li>
          );
        })}
      </ol>
      <div aria-hidden className="flex justify-between text-xs text-muted-foreground"><span>{name(days[0].start)}</span><span>{t("backups.days.today")}</span></div>
    </div>
  );
}
