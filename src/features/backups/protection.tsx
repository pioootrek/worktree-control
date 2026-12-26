"use client";

import { CalendarClock, ChevronRight, CloudUpload, HardDrive, TriangleAlert, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { formatAge } from "@/components/view-state";
import { cadence, formatUntil } from "@/features/exports/exports-model";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { useI18n } from "@/i18n/provider";
import type { TranslationKey } from "@/i18n/messages";
import { cn } from "@/lib/utils";
import { countForm, lastGoodCopy, offHostCopies, recoveryDays, sending, usedBytes, type BackupOverview, type Need, type RecoveryDay, type RemoteStatus } from "./backup-model";

type Tone = "good" | "attention" | "idle";
const DISCS: Record<Tone, string> = {
  good: "bg-success text-success-foreground", attention: "bg-warning text-warning-foreground", idle: "bg-muted text-muted-foreground",
};

/** How the data get to safety, from left to right: the schedule makes a copy here, and a transfer takes it off this host. */
export function Protection({ overview, remote, unread, found, now, day, onDay }: {
  overview: BackupOverview;
  remote: RemoteStatus | null;
  /** The transfers could not be read; what `remote` holds then is from an earlier read. */
  unread: boolean;
  /** What needs the user. */
  found: readonly Need[];
  now: number;
  /** The day whose copies the list shows alone. */
  day: number | null;
  onDay: (start: number) => void;
}) {
  const { t, locale } = useI18n();
  const { copies, policy, schedule } = overview;
  const has = (...ids: Need["id"][]) => found.some(({ id }) => ids.includes(id));
  /** Why a layer needs the user, in a few words; the list of what needs them says what to do. */
  const reasons = (of: Partial<Record<Need["id"], TranslationKey>>) => found.flatMap(need => {
    const key = of[need.id];
    return key === undefined ? [] : [t(key, need.id === "remoteFailed" ? { count: need.count } : {})];
  });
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
          reasons={reasons({ schedule: "backups.layer.reason.schedule", late: "backups.layer.reason.late" })}
          value={policy.intervalSeconds === null ? t("backups.layer.manual") : <span className="inline-block first-letter:uppercase">{cadence(policy.intervalSeconds, t, locale)}</span>}
          detail={policy.intervalSeconds === null ? t("backups.layer.manualHint") : next === null ? t("backups.layer.noNext") : t("backups.layer.next", { when: formatUntil(locale, next, now) ?? t("backups.layer.anyMoment") })} />
        <Layer id="local" icon={HardDrive} title={t("backups.layer.local")} tone={last === null || has("late", "manualOnly", "space") ? "attention" : "good"} linked
          reasons={reasons({ late: "backups.layer.reason.old", manualOnly: "backups.layer.reason.old", space: "backups.layer.reason.space" })}
          value={last ? <time dateTime={last.createdAt}>{formatAge(locale, Date.parse(last.createdAt), now)}</time> : t("backups.layer.noCopy")}
          detail={last ? moment(Date.parse(last.createdAt)) : t("backups.layer.noCopyHint")}>
          <div className="mt-2 grid gap-1">
            <div aria-hidden className="h-1.5 overflow-hidden rounded-full bg-muted"><div className={cn("h-full min-w-1 rounded-full", has("space") ? "bg-warning-foreground" : "bg-success-foreground")} style={{ width: `${share * 100}%` }} /></div>
            <p className="text-xs text-muted-foreground tabular-nums">{t("backups.layer.room", { count: copies.length.toLocaleString(locale), size: formatBytes(used) ?? "", budget: formatBytes(policy.maxBytes) ?? "" })}</p>
          </div>
        </Layer>
        <Layer id="offHost" icon={CloudUpload} title={t("backups.layer.offHost")} tone={remote === null || !remote.enabled ? "idle" : confirmed === null || has("remoteFailed", "remoteBehind", "remoteFull") ? "attention" : unread ? "idle" : "good"} linked
          reasons={[...(unread && remote !== null ? [t("backups.layer.stale")] : []), ...reasons({ remoteFailed: "backups.layer.reason.remoteFailed", remoteFull: "backups.layer.reason.remoteFull", remoteBehind: "backups.layer.reason.remoteBehind" })]}
          value={remote === null ? t(unread ? "backups.layer.unread" : "backups.layer.reading") : !remote.enabled ? t("backups.layer.onlyHere") : confirmed ? <time dateTime={confirmed.dataAt}>{formatAge(locale, Date.parse(confirmed.dataAt), now)}</time> : t("backups.layer.nothingYet")}
          detail={remote === null ? unread ? t("backups.layer.unreadHint") : null : !remote.enabled ? t("backups.layer.onlyHereHint")
            : [...(confirmed ? [!unread && offHostCopies(remote).has(last?.id ?? "") ? t("backups.layer.newestIsOff") : moment(Date.parse(confirmed.dataAt))] : []), ...(onWay > 0 ? [t("backups.layer.onWay", { count: onWay })] : [])].join(" · ")} />
      </ol>
      {copies.length > 0 && <RecoveryDays days={recoveryDays(copies, now)} chosen={day} onChoose={onDay} />}
    </section>
  );
}

function Layer({ id, icon: Icon, title, tone, value, reasons, detail, linked = false, children }: {
  id: string;
  icon: LucideIcon;
  title: string;
  tone: Tone;
  value: ReactNode;
  /** What its tone is about, before anything good. */
  reasons: readonly string[];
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
        <p className="text-lg leading-6 font-semibold wrap-anywhere text-pretty">{value}</p>
        {reasons.map(reason => <p key={reason} className="mt-0.5 text-xs font-medium text-pretty text-warning-foreground" data-layer-reason>{reason}</p>)}
        {detail && <p className="mt-0.5 text-xs text-pretty text-muted-foreground">{detail}</p>}
        {children}
      </div>
    </li>
  );
}

/**
 * One cell a day: whether there is a copy of that day to return to. The figure in it says how many, so the colour is not
 * alone. A day with copies is a button that shows them alone in the list.
 */
function RecoveryDays({ days, chosen, onChoose }: { days: readonly RecoveryDay[]; chosen: number | null; onChoose: (start: number) => void }) {
  const { t, locale } = useI18n();
  const covered = days.filter(({ good }) => good > 0).length;
  const name = (start: number) => new Date(start).toLocaleDateString(locale, { day: "numeric", month: "short" });
  const saying = ({ good, other }: RecoveryDay) => (good > 0 ? t(`backups.days.good.${countForm(locale, good)}`, { count: good }) : other > 0 ? t(`backups.days.other.${countForm(locale, other)}`, { count: other }) : t("backups.days.none"));
  return (
    <div className="grid gap-2 border-t px-4 py-3" data-backup-days>
      <div className="flex flex-wrap items-baseline justify-between gap-x-4 gap-y-0.5">
        <h2 className="text-xs font-medium">{t("backups.days")}</h2>
        <p className="text-xs text-muted-foreground tabular-nums">{t("backups.days.covered", { count: covered, days: days.length })}</p>
      </div>
      <ol className="grid grid-cols-7 gap-1 @3xs:grid-cols-14">
        {days.map(day => {
          const { start, good, other } = day;
          const said = `${name(start)}: ${saying(day)}`;
          const cell = cn("grid h-8 w-full place-items-center rounded-sm text-xs font-medium tabular-nums",
            good > 0 ? "bg-success-foreground/15 text-success-foreground" : other > 0 ? "border border-warning-foreground/40 bg-warning text-warning-foreground" : "border border-dashed text-muted-foreground");
          return (
            <li key={start} data-day={good > 0 ? "good" : other > 0 ? "other" : "none"}>
              <Tooltip>
                <TooltipTrigger asChild>
                  {good + other > 0
                    ? <button type="button" aria-label={said} aria-pressed={chosen === start} onClick={() => onChoose(start)} data-backup-day={start}
                        className={cn(cell, "cursor-pointer outline-none hover:ring-1 hover:ring-current focus-visible:ring-3 focus-visible:ring-ring aria-pressed:ring-2 aria-pressed:ring-current")}>{good > 0 ? good : "!"}</button>
                    : <span className={cell}><span className="sr-only">{said}</span><span aria-hidden>–</span></span>}
                </TooltipTrigger>
                <TooltipContent>{said}{good + other > 0 && <span className="block opacity-80">{t(chosen === start ? "backups.filter.clear" : "backups.days.show")}</span>}</TooltipContent>
              </Tooltip>
            </li>
          );
        })}
      </ol>
      <div aria-hidden className="flex justify-between text-xs text-muted-foreground"><span>{name(days[0].start)}</span><span>{t("backups.days.today")}</span></div>
    </div>
  );
}
