"use client";

import { CircleAlert, CloudUpload, ListFilter, Lock, RotateCcw, ScanSearch, TriangleAlert } from "lucide-react";
import { useState } from "react";

import { FilterSelect } from "@/components/filter-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Value } from "@/components/value";
import { ViewEmpty } from "@/components/view-state";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { Disclosure } from "@/features/system/disclosure";
import { useI18n } from "@/i18n/provider";
import { filterCopies, takenBefore, type BackupEntry, type CopyFilter } from "./backup-model";
import { Command, CopyDate, useMoment } from "./parts";

const PAGE = 25;
const FILTERS = ["all", "restorable", "offHost", "problem"] as const satisfies readonly CopyFilter[];

/** The copies in the installation's catalogue, newest first, and the way to restore each. */
export function CopyList({ copies, newest, offHost, now, filter, onFilter, restorable, onOpen }: {
  copies: readonly BackupEntry[];
  /** The newest good copy. */
  newest: string | null;
  /** The copies confirmed off this host; null when no transfer is set up. */
  offHost: ReadonlySet<string> | null;
  now: number;
  filter: CopyFilter;
  onFilter: (filter: CopyFilter) => void;
  /** Whether a restore may be started here; otherwise a copy can only be checked. */
  restorable: boolean;
  onOpen: (copy: BackupEntry) => void;
}) {
  const { t, locale } = useI18n();
  const moment = useMoment();
  const [shown, setShown] = useState(PAGE);
  const filtered = filterCopies(copies, filter, offHost ?? undefined);
  return (
    <div className="grid min-w-0 gap-3" data-backup-copies>
      {(copies.length > 1 || filter !== "all") && (
        <div className="flex flex-wrap items-center justify-between gap-2">
          <FilterSelect icon={ListFilter} label={t("backups.filter")} value={filter} onChange={value => { onFilter(value as CopyFilter); setShown(PAGE); }}
            options={FILTERS.filter(id => id !== "offHost" || offHost !== null || filter === id).map(id => [id, t(`backups.filter.${id}`)] as const)} />
          <p className="text-xs text-muted-foreground tabular-nums">{t("backups.shown", { count: Math.min(shown, filtered.length).toLocaleString(locale), total: filtered.length.toLocaleString(locale) })}</p>
        </div>
      )}
      {filtered.length === 0 ? <ViewEmpty title={t("backups.filter.none")} action={<Button type="button" variant="outline" size="sm" onClick={() => onFilter("all")}>{t("backups.filter.clear")}</Button>} /> : (
        <ul className="min-w-0 divide-y rounded-lg border" aria-label={t("backups.copies")}>
          {filtered.slice(0, shown).map(copy => {
            const before = takenBefore(copy.id);
            const usable = copy.compatibility === "supported";
            return (
              <li key={copy.id} className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 sm:px-4" data-backup-row={copy.id}>
                <div className="grid min-w-0 grow basis-64 gap-1">
                  <div className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1">
                    <CopyDate at={copy.createdAt} now={now} />
                    {copy.id === newest && <Badge variant="outline" className="border-success-foreground/30 text-success-foreground">{t("backups.newest")}</Badge>}
                    {offHost?.has(copy.id) && <Badge variant="outline"><CloudUpload aria-hidden />{t("backups.offHost.badge")}</Badge>}
                    {before !== null && <Badge variant="outline"><Lock aria-hidden />{t(`backups.before.${before}`)}</Badge>}
                  </div>
                  <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-xs text-muted-foreground">
                    <span className="tabular-nums">{formatBytes(copy.sizeBytes) ?? t("backups.sizeUnknown")}</span>
                    <Value kind="id" value={copy.id} hideLabel className="max-w-56" />
                  </div>
                  {!usable && <Fault icon={CircleAlert} className="text-destructive" text={t("backups.copy.unsupported")} />}
                  {usable && copy.verification === "failed" && <Fault icon={CircleAlert} className="text-destructive" text={t("backups.copy.failed")} />}
                  {usable && copy.verification === "unverified" && <Fault icon={TriangleAlert} className="text-warning-foreground" text={t("backups.copy.unverified")} />}
                </div>
                {usable && (
                  <Button type="button" variant="outline" size="sm" onClick={() => onOpen(copy)} aria-label={t(restorable ? "backups.restore.of" : "backups.check.of", { date: moment(copy.createdAt) })} data-backup-open>
                    {restorable ? <RotateCcw aria-hidden /> : <ScanSearch aria-hidden />}{t(restorable ? "backups.restore" : "backups.check")}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {filtered.length > shown && <Button type="button" variant="outline" size="sm" className="justify-self-center" onClick={() => setShown(count => count + PAGE)}>{t("backups.more", { count: Math.min(PAGE, filtered.length - shown) })}</Button>}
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
