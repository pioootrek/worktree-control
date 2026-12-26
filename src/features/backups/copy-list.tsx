"use client";

import { CalendarDays, CircleAlert, CloudUpload, ListFilter, Lock, RotateCcw, ScanSearch, TriangleAlert, X } from "lucide-react";
import { useState } from "react";

import { FilterSelect } from "@/components/filter-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Value } from "@/components/value";
import { ViewEmpty } from "@/components/view-state";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { Disclosure } from "@/features/system/disclosure";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { byDay, dayOf, filterCopies, takenBefore, type BackupEntry, type CopyFilter } from "./backup-model";
import { Command, CopyDate, useMoment } from "./parts";

const PAGE = 25;
const FILTERS = ["all", "restorable", "offHost", "problem"] as const satisfies readonly CopyFilter[];

/** The copies in the installation's catalogue by day, newest first, and the way to restore each. */
export function CopyList({ copies, newest, offHost, now, filter, onFilter, day, onAnyDay, restorable, onOpen }: {
  copies: readonly BackupEntry[];
  /** The newest good copy. */
  newest: string | null;
  /** The copies confirmed off this host; null when no transfer is set up. */
  offHost: ReadonlySet<string> | null;
  now: number;
  filter: CopyFilter;
  onFilter: (filter: CopyFilter) => void;
  /** The one day shown; null for all. */
  day: number | null;
  onAnyDay: () => void;
  /** Whether a restore may be started here; otherwise a copy can only be checked. */
  restorable: boolean;
  onOpen: (copy: BackupEntry) => void;
}) {
  const { t, locale } = useI18n();
  const moment = useMoment();
  const [shown, setShown] = useState(PAGE);
  const filtered = filterCopies(copies, filter, offHost ?? undefined).filter(({ createdAt }) => day === null || dayOf(createdAt) === day);
  const today = dayOf(new Date(now).toISOString())!;
  const yesterday = dayOf(new Date(today - 1).toISOString());
  const date = (start: number) => new Date(start).toLocaleDateString(locale, { weekday: "long", day: "numeric", month: "long", ...(new Date(start).getFullYear() === new Date(now).getFullYear() ? {} : { year: "numeric" }) });
  const heading = (start: number | null) => (start === null ? t("backups.undated") : start === today ? `${t("backups.days.today")}, ${date(start)}` : start === yesterday ? `${t("backups.days.yesterday")}, ${date(start)}` : date(start));
  return (
    <div className="@container grid min-w-0 gap-3" data-backup-copies>
      {(copies.length > 1 || filter !== "all" || day !== null) && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 max-w-full flex-wrap items-center gap-2">
            <FilterSelect icon={ListFilter} label={t("backups.filter")} value={filter} onChange={value => { onFilter(value as CopyFilter); setShown(PAGE); }}
              options={FILTERS.filter(id => id !== "offHost" || offHost !== null || filter === id).map(id => [id, t(`backups.filter.${id}`)] as const)} />
            {day !== null && (
              <Button type="button" variant="outline" className="h-auto min-h-8 max-w-full shrink border-primary whitespace-normal" aria-label={t("backups.days.clear", { date: date(day) })} title={t("backups.filter.clear")} onClick={onAnyDay} data-backup-day-clear>
                <CalendarDays aria-hidden className="text-muted-foreground" />{date(day)}<X aria-hidden />
              </Button>
            )}
          </div>
          <p role="status" className="text-xs text-muted-foreground tabular-nums">{t("backups.shown", { count: Math.min(shown, filtered.length).toLocaleString(locale), total: filtered.length.toLocaleString(locale) })}</p>
        </div>
      )}
      {filtered.length === 0 ? <ViewEmpty title={t("backups.filter.none")} action={<Button type="button" variant="outline" size="sm" onClick={() => { onFilter("all"); if (day !== null) onAnyDay(); }}>{t("backups.filter.clear")}</Button>} /> : (
        <div className="min-w-0 divide-y overflow-hidden rounded-lg border">
          {byDay(filtered.slice(0, shown)).map(({ day: taken, copies: rows }) => (
            <section key={taken ?? "undated"} aria-labelledby={`backup-day-${taken ?? "undated"}`} className="min-w-0" data-backup-group={taken ?? "undated"}>
              <h3 id={`backup-day-${taken ?? "undated"}`} className="border-b bg-muted/50 px-3 py-1.5 text-xs font-medium text-muted-foreground @xl:px-4"><span className="inline-block first-letter:uppercase">{heading(taken)}</span></h3>
              <ul className="min-w-0 divide-y" aria-labelledby={`backup-day-${taken ?? "undated"}`}>
                {rows.map(copy => {
                  const before = takenBefore(copy.id);
                  const usable = copy.compatibility === "supported";
                  return (
                    <li key={copy.id} className="grid min-w-0 items-center justify-items-start @xs:grid-cols-[minmax(0,1fr)_auto] gap-x-4 gap-y-1 px-3 py-2.5 @xl:px-4" data-backup-row={copy.id}>
                      <div className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1", !usable && "col-span-full")}>
                        <CopyDate at={copy.createdAt} now={now} hour />
                        {copy.id === newest && <Badge variant="outline" className="border-success-foreground/30 text-success-foreground">{t("backups.newest")}</Badge>}
                        {offHost?.has(copy.id) && <Badge variant="outline"><CloudUpload aria-hidden />{t("backups.offHost.badge")}</Badge>}
                        {before !== null && <Badge variant="outline"><Lock aria-hidden />{t(`backups.before.${before}`)}</Badge>}
                      </div>
                      {usable && (
                        <Button type="button" variant="outline" size="lg" className="@xl:row-span-2 @xl:h-8" onClick={() => onOpen(copy)} aria-label={t(restorable ? "backups.restore.of" : "backups.check.of", { date: moment(copy.createdAt) })} data-backup-open>
                          {restorable ? <RotateCcw aria-hidden /> : <ScanSearch aria-hidden />}{t(restorable ? "backups.restore" : "backups.check")}
                        </Button>
                      )}
                      <div className={cn("col-span-full grid min-w-0 gap-1", usable && "@xl:col-span-1")}>
                        <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                          <span className="tabular-nums">{formatBytes(copy.sizeBytes) ?? t("backups.sizeUnknown")}</span>
                          <Value kind="id" value={copy.id} hideLabel className="max-w-56" />
                        </div>
                        {!usable && <Fault icon={CircleAlert} className="text-destructive" text={t("backups.copy.unsupported")} />}
                        {usable && copy.verification === "failed" && <Fault icon={CircleAlert} className="text-destructive" text={t("backups.copy.failed")} />}
                        {usable && copy.verification === "unverified" && <Fault icon={TriangleAlert} className="text-warning-foreground" text={t("backups.copy.unverified")} />}
                      </div>
                    </li>
                  );
                })}
              </ul>
            </section>
          ))}
        </div>
      )}
      {filtered.length > shown && <Button type="button" variant="outline" size="sm" className="h-auto min-h-7 max-w-full justify-self-center whitespace-normal" onClick={() => setShown(count => count + PAGE)}>{t("backups.more", { count: Math.min(PAGE, filtered.length - shown) })}</Button>}
      <Disclosure title={t("backups.elsewhere")} data-backup-elsewhere>
        <p className="max-w-prose text-sm">{t("backups.elsewhere.create")}</p>
        <Command className="max-w-prose" value="worktree-control backup create DIRECTORY" />
        <p className="max-w-prose text-sm">{t("backups.elsewhere.restore")}</p>
        <Command className="max-w-prose" value="worktree-control backup restore DIRECTORY --confirm replace-entire-installation" />
      </Disclosure>
    </div>
  );
}

function Fault({ icon: Icon, className, text }: { icon: typeof CircleAlert; className: string; text: string }) {
  return <p className="flex max-w-prose items-start gap-1.5 text-sm"><Icon aria-hidden className={`mt-0.5 size-4 shrink-0 ${className}`} />{text}</p>;
}
