"use client";

import { Info } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { WorktreeFilter } from "./worktree-insights";

export interface WorktreeFigure {
  id: "server" | "worktrees" | "disk" | "review";
  label: string;
  value: string;
  hint?: string;
  /** Left out below the list's table width, where what it says is already on the page. */
  wideOnly?: boolean;
  /** The list shows what this figure counts. */
  active: boolean;
  onSelect: () => void;
}

/**
 * The figures above the list; each one narrows or orders it, and the last explains what it suggests. Below the list's
 * table width they are one wrapping line of small buttons, so that the list itself starts on the first screen.
 */
export function WorktreeFigures({ figures, review, measured, onFilter }: {
  figures: readonly WorktreeFigure[];
  review: { inactive: number; merged: number; unknown: number };
  /** How much of the list the disk figure covers; undefined when it covers all of it. */
  measured?: string;
  onFilter: (filter: WorktreeFilter) => void;
}) {
  const { t } = useI18n();
  return (
    <div role="group" aria-label={t("worktreeLayout.summary")} className="flex flex-wrap gap-1.5 @3xl:grid @3xl:grid-cols-4 @3xl:gap-2">
      {figures.map(({ id, label, value, hint, wideOnly, active, onSelect }) => (
        <div key={id} className={cn("relative grid min-w-0 @max-3xl:flex @max-3xl:items-center", wideOnly && "@max-3xl:hidden")}>
          <button type="button" aria-pressed={active} onClick={onSelect}
            className={cn(
              "grid min-w-0 content-start gap-0.5 rounded-lg border px-3 py-2 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-none",
              "@max-3xl:flex @max-3xl:min-h-7 @max-3xl:items-center @max-3xl:gap-1.5 @max-3xl:px-2 @max-3xl:py-0.5",
              active && "border-primary/50 bg-primary/[0.04]",
            )}>
            <span className="text-xs text-muted-foreground">{label}</span>
            <span title={value} className="line-clamp-2 font-mono text-sm font-medium wrap-anywhere tabular-nums @max-3xl:text-xs">{value}</span>
            {hint && <span className="text-xs text-muted-foreground @max-3xl:sr-only">{hint}</span>}
          </button>
          {id === "review" && <ReviewHelp {...review} measured={measured} onFilter={onFilter} />}
        </div>
      ))}
    </div>
  );
}

function ReviewHelp({ inactive, merged, unknown, measured, onFilter }: { inactive: number; merged: number; unknown: number; measured?: string; onFilter: (filter: WorktreeFilter) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon-xs" className="text-muted-foreground @3xl:absolute @3xl:top-1.5 @3xl:right-1.5" aria-label={t("overview.definitions")}><Info aria-hidden /></Button>
      </PopoverTrigger>
      <PopoverContent align="end" collisionPadding={8} aria-label={t("overview.definitions")} className="w-80 max-w-[calc(100vw-1rem)] gap-3 text-xs">
        <p className="text-sm text-pretty">{t("overview.reviewIntro")}</p>
        <dl className="grid gap-2">
          {([["inactive", inactive, "overview.reviewInactive"], ["merged", merged, "overview.reviewMerged"]] as const).map(([filter, count, text]) => (
            <div key={filter} className="grid gap-0.5">
              <dt>
                <Button variant="link" size="xs" className="h-6 px-0" onClick={() => { onFilter(filter); setOpen(false); }}>
                  {t(`overview.filter.${filter}`)}<span className="font-mono tabular-nums">{count}</span>
                </Button>
              </dt>
              <dd className="text-pretty text-muted-foreground">{t(text)}</dd>
            </div>
          ))}
        </dl>
        <p className="text-pretty text-muted-foreground">{t("overview.reviewExcluded")}</p>
        {unknown > 0 && <p className="text-pretty text-muted-foreground">{t("overview.reviewUnknown", { count: unknown })}</p>}
        <p className="border-t pt-3 text-pretty text-muted-foreground">{t("overview.diskMethod")}{measured && ` ${measured}.`}</p>
      </PopoverContent>
    </Popover>
  );
}
