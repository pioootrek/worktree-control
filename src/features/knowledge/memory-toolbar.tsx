"use client";

import { useState, type ReactNode } from "react";
import { SlidersHorizontal } from "lucide-react";
import { FilterSelect } from "@/components/filter-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ViewSearch } from "@/features/commands";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { defaultMemorySearch, type MemorySearchState } from "./memory-navigation";

const KINDS = ["memory", "task", "thread", "reply"] as const;
const STATUSES = ["active", "archived", "superseded", "open", "in_progress", "blocked", "done"] as const;

const typedFields = ({ query, tag, legacyId, inactive }: MemorySearchState) => JSON.stringify([query, tag, legacyId, inactive]);

/** Whether the search asks for less than the whole active memory. */
export const isMemoryNarrowed = (search: MemorySearchState) =>
  typedFields(search) !== typedFields(defaultMemorySearch) || search.kind !== defaultMemorySearch.kind || search.status !== defaultMemorySearch.status;

/** The search and filters of Memory. The two choices apply at once; what is typed waits for Filter or Enter. */
export function MemoryToolbar({ search, onSearch, onClear, children }: {
  search: MemorySearchState; onSearch: (search: MemorySearchState) => void; onClear: () => void; children: ReactNode;
}) {
  const { t } = useI18n();
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [draft, setDraft] = useState(search);
  const [shown, setShown] = useState(() => typedFields(search));
  if (shown !== typedFields(search)) { setShown(typedFields(search)); setDraft(search); }
  const edit = (patch: Partial<MemorySearchState>) => setDraft(current => ({ ...current, ...patch }));
  const apply = (patch: Partial<MemorySearchState>) => onSearch({ ...draft, kind: search.kind, status: search.status, ...patch, offset: 0 });
  const extra = Number(Boolean(search.tag)) + Number(Boolean(search.legacyId)) + Number(search.inactive);
  return <form className="flex flex-wrap items-center gap-2" onSubmit={event => { event.preventDefault(); apply({}); }}>
    <div className="contents sm:flex sm:min-w-72 sm:max-w-md sm:flex-1 sm:items-center sm:gap-2">
      <Label htmlFor="memory-query" className="sr-only">{t("knowledge.searchContent")}</Label>
      <ViewSearch id="memory-query" type="text" maxLength={200} className="sm:w-auto sm:flex-1" value={draft.query} placeholder={t("knowledge.searchContent")} onChange={event => edit({ query: event.target.value })} />
      <Button type="submit" variant="outline">{t("knowledge.filter")}</Button>
    </div>
    {/* Radix keeps a native select inside a form and may report it as emptied; no choice here is empty. */}
    <FilterSelect label={t("knowledge.sourceKind")} value={search.kind || "all"}
      options={[["all", t("knowledge.all")], ...KINDS.map(value => [value, t(`knowledge.source.${value}`)] as const)]}
      onChange={value => { if (value) apply({ kind: value === "all" ? "" : value as MemorySearchState["kind"] }); }} />
    <FilterSelect label={t("knowledge.status")} value={search.status || "all"}
      options={[["all", t("knowledge.all")], ...STATUSES.map(value => [value, t(`knowledge.${value}`)] as const)]}
      onChange={value => { if (value) apply({ status: value === "all" ? "" : value as MemorySearchState["status"] }); }} />
    <Button type="button" variant="outline" aria-expanded={filtersOpen} aria-controls="memory-extra-filters" onClick={() => setFiltersOpen(open => !open)}>
      <SlidersHorizontal aria-hidden />{t("knowledgeLayout.moreFilters")}{extra > 0 && <Badge variant="secondary" className="px-1.5 font-mono">{extra}</Badge>}
    </Button>
    {isMemoryNarrowed(search) && <Button type="button" variant="ghost" onClick={() => { setDraft(defaultMemorySearch); onClear(); }}>{t("knowledge.clearFilters")}</Button>}
    {children}
    <div id="memory-extra-filters" className={cn("w-full flex-wrap items-end gap-x-4 gap-y-3 border-t pt-3", filtersOpen ? "flex" : "hidden")}>
      <div className="min-w-40 flex-1 space-y-1.5 sm:max-w-56"><Label htmlFor="memory-tag">{t("knowledge.tag")}</Label><Input id="memory-tag" value={draft.tag} maxLength={80} onChange={event => edit({ tag: event.target.value })} /></div>
      <div className="min-w-40 flex-1 space-y-1.5 sm:max-w-56"><Label htmlFor="memory-legacy">{t("knowledge.legacyId")}</Label><Input id="memory-legacy" value={draft.legacyId} maxLength={160} onChange={event => edit({ legacyId: event.target.value })} /></div>
      <div className="flex min-h-8 items-center gap-2"><Checkbox id="memory-inactive" checked={draft.inactive} onCheckedChange={checked => edit({ inactive: checked === true })} /><Label htmlFor="memory-inactive">{t("knowledge.includeInactive")}</Label></div>
    </div>
  </form>;
}
