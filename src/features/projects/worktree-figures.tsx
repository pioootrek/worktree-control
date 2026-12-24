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
  /** The list shows what this figure counts. */
  active: boolean;
  onSelect: () => void;
}

/** The figures above the list; each one narrows or orders it, and the last explains what it suggests. */
export function WorktreeFigures({ figures, review, onFilter }: {
  figures: readonly WorktreeFigure[];
  review: { inactive: number; merged: number; unknown: number };
  onFilter: (filter: WorktreeFilter) => void;
}) {
  const { t } = useI18n();
  return (
    <div role="group" aria-label={t("worktreeLayout.summary")} className="grid grid-cols-2 gap-2 @3xl:grid-cols-4">
      {figures.map(({ id, label, value, hint, active, onSelect }) => (
        <div key={id} className="relative grid min-w-0">
          <button type="button" aria-pressed={active} onClick={onSelect}
            className={cn(
              "grid min-w-0 content-start gap-0.5 rounded-lg border px-3 py-2 text-left outline-none transition-colors hover:bg-muted/50 focus-visible:border-ring focus-visible:ring-3 focus-visible:ring-ring/50 motion-reduce:transition-none",
              active && "border-primary/50 bg-primary/[0.04]",
            )}>
            <span className="text-xs text-muted-foreground">{label}</span>
            <span title={value} className="line-clamp-2 font-mono text-sm font-medium wrap-anywhere tabular-nums">{value}</span>
            {hint && <span className="text-xs text-muted-foreground">{hint}</span>}
          </button>
          {id === "review" && <ReviewHelp {...review} onFilter={onFilter} />}
        </div>
      ))}
    </div>
  );
}

function ReviewHelp({ inactive, merged, unknown, onFilter }: { inactive: number; merged: number; unknown: number; onFilter: (filter: WorktreeFilter) => void }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="icon-xs" className="absolute top-1.5 right-1.5 text-muted-foreground" aria-label={t("overview.definitions")}><Info aria-hidden /></Button>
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
        <p className="border-t pt-3 text-pretty text-muted-foreground">{t("overview.diskMethod")}</p>
      </PopoverContent>
    </Popover>
  );
}
