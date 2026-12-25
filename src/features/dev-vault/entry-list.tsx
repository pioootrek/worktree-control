"use client";

import type { KeyboardEvent } from "react";

import { Badge } from "@/components/ui/badge";
import { formatAge } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { FoundEntry } from "./vault-model";

const NAMES_SHOWN = 4;

/** Moves between the entries with the arrow keys; Enter opens the one with focus, as for any button. */
function moveFocus(event: KeyboardEvent<HTMLElement>) {
  const step = event.key === "ArrowDown" ? 1 : event.key === "ArrowUp" ? -1 : 0;
  if (step === 0) return;
  const rows = [...event.currentTarget.querySelectorAll<HTMLElement>("[data-vault-open]")];
  const at = rows.indexOf(document.activeElement as HTMLElement);
  const next = rows[at + step];
  if (at < 0 || !next) return;
  event.preventDefault();
  next.focus();
}

/** The entries of a registration: across the page before one is chosen, a narrow column beside it afterwards. */
export function EntryList({ found, selected, compact, now, onOpen }: {
  found: readonly FoundEntry[];
  selected: string | null;
  compact: boolean;
  now: number;
  onOpen: (entryId: string) => void;
}) {
  const { t, locale } = useI18n();
  return (
    <ul aria-label={t("vault.entries")} className="min-w-0 self-start divide-y rounded-lg border" onKeyDown={moveFocus} data-vault-entries>
      {found.map(({ entry, names, matched }) => {
        const facts = [t("vault.variablesCount", { count: entry.variableNames.length }), t("vault.revision", { revision: entry.revision })].join(" · ");
        // The names a search found all show, so that the user sees why the entry is here.
        const shown = names.slice(0, Math.max(NAMES_SHOWN, matched.size));
        return (
          <li key={entry.entryId} className="first:rounded-t-lg last:rounded-b-lg">
            <button type="button" data-vault-open={entry.entryId} aria-current={entry.entryId === selected || undefined} onClick={() => onOpen(entry.entryId)}
              className={cn("grid w-full min-w-0 gap-x-6 gap-y-1.5 px-3 py-2.5 text-left outline-none hover:bg-muted/50 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-[current]:bg-muted aria-[current]:shadow-[inset_2px_0_0_var(--primary)]",
                !compact && "md:grid-cols-[minmax(0,2fr)_minmax(0,5fr)_9rem] md:items-center")}>
              <span className="grid min-w-0 gap-0.5">
                <span className="text-sm font-medium break-all">{entry.name}</span>
                <span className="text-xs text-muted-foreground tabular-nums">{facts}</span>
              </span>
              {!compact && (
                <span className="flex min-w-0 flex-wrap gap-1">
                  {shown.map(name => <Badge key={name} variant="outline" className={cn("h-auto max-w-full font-mono font-normal whitespace-normal wrap-anywhere text-muted-foreground", matched.has(name) && "border-primary text-foreground")}>{name}</Badge>)}
                  {names.length > shown.length && <Badge variant="outline" className="font-normal text-muted-foreground">+{names.length - shown.length}</Badge>}
                  {names.length === 0 && <span className="text-xs text-muted-foreground">{t("vault.entry.empty")}</span>}
                </span>
              )}
              <time dateTime={entry.updatedAt} title={new Date(entry.updatedAt).toLocaleString(locale)} className={cn("text-xs text-muted-foreground", !compact && "md:text-right")}>
                {t("vault.changedAt", { age: formatAge(locale, Date.parse(entry.updatedAt), now) })}
              </time>
            </button>
          </li>
        );
      })}
    </ul>
  );
}
