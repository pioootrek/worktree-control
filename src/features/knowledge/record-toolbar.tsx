"use client";

import { useState, type ReactNode } from "react";
import { FilterSelect } from "@/components/filter-select";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { ViewSearch } from "@/features/commands";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { KnowledgeFilters, KnowledgeTaskCounts } from "@/shared/contracts/knowledge";

const VIEWS = ["active", "now", "next", "blocked", "done", "all"] as const;
const STATUSES = ["open", "in_progress", "blocked", "done", "archived"] as const;
const PRIORITIES = ["now", "next", "later"] as const;

/** The filters behind each ready view of the backlog, without the typed text. */
const VIEW_FILTERS: Record<typeof VIEWS[number], KnowledgeFilters> = {
  active: { activeOnly: true },
  now: { activeOnly: true, priority: "now" },
  next: { activeOnly: true, priority: "next" },
  blocked: { activeOnly: true, status: "blocked" },
  done: { activeOnly: false, status: "done" },
  all: { activeOnly: false },
};

/** The status alone says whether closed tasks count, so a view named after one does not compare `activeOnly`. */
function currentView(filters: KnowledgeFilters) {
  return VIEWS.find(view => {
    const { activeOnly, status, priority } = VIEW_FILTERS[view];
    return filters.status === status && filters.priority === priority && (status !== undefined || Boolean(filters.activeOnly) === activeOnly);
  });
}

/** Whether anything besides a ready view narrows the list. */
export const isNarrowed = (filters: KnowledgeFilters) => Boolean(filters.query) || !currentView(filters);

export function RecordToolbar({ tasks, filters, counts, onApply, onClear, children }: {
  tasks: boolean; filters: KnowledgeFilters; counts: KnowledgeTaskCounts | null;
  onApply: (filters: KnowledgeFilters) => void; onClear: () => void; children: ReactNode;
}) {
  const { t } = useI18n();
  const applied = filters.query ?? "";
  const [text, setText] = useState(applied);
  const [shown, setShown] = useState(applied);
  if (shown !== applied) { setShown(applied); setText(applied); }
  const view = currentView(filters);
  // A choice takes the typed text along, so nothing typed is lost.
  const apply = (next: KnowledgeFilters) => onApply({ ...next, query: text });
  return <div className="flex flex-wrap items-center gap-2">
    {tasks && <nav className="flex w-full flex-wrap gap-0.5" aria-label={t("knowledge.taskViews")}>
      {VIEWS.map(name => <Button key={name} size="sm" variant={view === name ? "secondary" : "ghost"} aria-pressed={view === name}
        className={cn(view !== name && "text-muted-foreground")} onClick={() => apply(VIEW_FILTERS[name])}>
        {t(`knowledge.${name}`)}<span className="font-mono text-xs font-normal text-muted-foreground tabular-nums">{counts?.[name] ?? "…"}</span>
      </Button>)}
    </nav>}
    <form className="contents items-center gap-2 sm:flex sm:min-w-72 sm:max-w-md sm:flex-1" onSubmit={event => { event.preventDefault(); apply(filters); }}>
      <Label htmlFor="knowledge-query" className="sr-only">{t(tasks ? "knowledge.searchTitle" : "knowledge.searchDiscussions")}</Label>
      <ViewSearch id="knowledge-query" type="text" maxLength={200} className="sm:w-auto sm:flex-1" value={text} onChange={event => setText(event.target.value)} placeholder={t(tasks ? "knowledge.searchPlaceholder" : "knowledge.searchDiscussionPlaceholder")} />
      <Button type="submit" variant="outline">{t("knowledge.filter")}</Button>
    </form>
    {tasks && <>
      <FilterSelect label={t("knowledge.status")} value={filters.status ?? "all"}
        options={[["all", t("knowledge.all")], ...STATUSES.map(value => [value, t(`knowledge.${value}`)] as const)]}
        onChange={value => apply({
          ...filters, status: value === "all" ? undefined : value as KnowledgeFilters["status"],
          activeOnly: value === "done" || value === "archived" ? false : filters.activeOnly,
        })} />
      <FilterSelect label={t("knowledge.priority")} value={filters.priority ?? "all"}
        options={[["all", t("knowledge.all")], ...PRIORITIES.map(value => [value, t(`knowledge.${value}`)] as const)]}
        onChange={value => apply({ ...filters, priority: value === "all" ? undefined : value as KnowledgeFilters["priority"] })} />
    </>}
    {isNarrowed(filters) && <Button variant="ghost" onClick={() => { setText(""); onClear(); }}>{t("knowledge.clearFilters")}</Button>}
    {children}
  </div>;
}
