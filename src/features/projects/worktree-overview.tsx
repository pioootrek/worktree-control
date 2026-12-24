"use client";

import { ArrowUpDown, FolderSearch, ListFilter, RefreshCw } from "lucide-react";
import { type KeyboardEvent, useEffect, useId, useRef, useState, useSyncExternalStore } from "react";

import { FilterSelect } from "@/components/filter-select";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { TableBody, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatAge, ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import { ViewSearch } from "@/features/commands";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { bytes } from "@/features/storage/resource-summary";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { livePhase } from "./registration-snapshot";
import type { RegistrationView } from "./registry-claims";
import { WorktreeDetails } from "./worktree-details";
import { type WorktreeFigure, WorktreeFigures } from "./worktree-figures";
import { filterWorktrees, groupByProject, worktreeInsights, worktreeSorts, type WorktreeFilter, type WorktreeSort } from "./worktree-insights";
import { rowKey, WorktreeRow, type WorktreeRowInsight } from "./worktree-row";
import { hasModifier, rowStep, useListLetters } from "./worktree-row-keys";

const SORT_KEY = "worktree-list-sort-v1";
const DEFAULT_SORT: WorktreeSort = "launched-desc";
const FILTERS = ["all", "running", "review", "inactive", "merged", "unmerged", "both"] as const satisfies readonly WorktreeFilter[];
const PAGE_SIZE = 20;
const ROWS = "[data-worktree-row]";

function subscribe(notify: () => void) {
  window.addEventListener("storage", notify);
  window.addEventListener(SORT_KEY, notify);
  return () => { window.removeEventListener("storage", notify); window.removeEventListener(SORT_KEY, notify); };
}
function readSort(): WorktreeSort {
  try { const value = window.localStorage.getItem(SORT_KEY) as WorktreeSort; return worktreeSorts.includes(value) ? value : DEFAULT_SORT; } catch { return DEFAULT_SORT; }
}

/** The browser's clock for ages, once a minute. */
function useNow() {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 60_000);
    return () => window.clearInterval(timer);
  }, []);
  return now;
}

/** The worktrees of one project, or of all of them by project: what runs, what is reserved, what changed, how old and how big. */
export function WorktreeOverview({ snapshots, aggregate = false, viewOf, busy, refreshing, onRefresh, logsOf }: {
  snapshots: ConfiguredSnapshot[]; aggregate?: boolean;
  /** The registry's view of a registration's claim. */
  viewOf: (snapshot: ConfiguredSnapshot) => RegistrationView;
  busy: boolean; refreshing: boolean; onRefresh: () => void;
  /** Opens the logs of a registration; undefined where the session may not read them. */
  logsOf: (projectId: string) => (() => void) | undefined;
}) {
  const { t, locale } = useI18n();
  const now = useNow();
  const headingId = useId();
  const lettersFree = useListLetters();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<WorktreeFilter>("all");
  const [page, setPage] = useState(0);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [openKey, setOpenKey] = useState<string | null>(null);
  const list = useRef<HTMLDivElement>(null);
  const search = useRef<HTMLInputElement>(null);
  const detailOrigin = useRef<{ element: HTMLElement | null; key: string } | null>(null);
  const sort = useSyncExternalStore(subscribe, readSort, () => DEFAULT_SORT);

  const rows: WorktreeRowInsight[] = snapshots.flatMap(entry => worktreeInsights(entry, now, viewOf(entry)));
  const results = groupByProject(filterWorktrees(rows, query, filter, sort)).flat();
  const pages = Math.max(1, Math.ceil(results.length / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const first = currentPage * PAGE_SIZE;
  const visible = results.slice(first, first + PAGE_SIZE);
  const tabStop = visible.some(row => rowKey(row) === activeKey) ? activeKey : visible.length > 0 ? rowKey(visible[0]) : null;
  const opened = openKey === null ? undefined : rows.find(row => rowKey(row) === openKey);
  const openedLogs = opened && logsOf(opened.snapshot.project.id);

  const changeSort = (value: WorktreeSort) => {
    try { window.localStorage.setItem(SORT_KEY, value); window.dispatchEvent(new Event(SORT_KEY)); } catch { /* Storage unavailable. */ }
    setPage(0);
  };
  const changeFilter = (value: WorktreeFilter) => { setFilter(value); setPage(0); };
  const show = (value: WorktreeFilter) => { setQuery(""); changeFilter(value); };
  const openDetails = (row: WorktreeRowInsight, element: HTMLElement | null) => {
    detailOrigin.current = { element, key: rowKey(row) };
    setOpenKey(rowKey(row));
  };

  const focusRow = (index: number) => list.current?.querySelectorAll<HTMLElement>(ROWS)[index]?.focus();
  const moveInList = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.defaultPrevented || hasModifier(event) || !(event.target instanceof Element) || !event.currentTarget.contains(event.target)) return;
    const row = event.target.closest(ROWS);
    if (!row) return;
    const next = rowStep(event.key, visible.findIndex(item => rowKey(item) === row.getAttribute("data-worktree-row")), visible.length, lettersFree());
    if (next === null) return;
    event.preventDefault();
    focusRow(next);
  };
  // With nothing focused, `j` or `k` enters the list.
  useEffect(() => {
    const enter = (event: globalThis.KeyboardEvent) => {
      if (event.defaultPrevented || hasModifier(event) || event.key !== "j" && event.key !== "k" || document.activeElement !== document.body || !lettersFree()) return;
      const row = list.current?.querySelector<HTMLElement>(`${ROWS}[tabindex="0"]`);
      if (!row) return;
      event.preventDefault();
      row.focus();
    };
    window.addEventListener("keydown", enter);
    return () => window.removeEventListener("keydown", enter);
  }, [lettersFree]);

  const measured = rows.filter(row => row.bytes !== null);
  const inactive = rows.filter(row => row.inactive === true).length;
  const merged = rows.filter(row => row.merged === true).length;
  const review = rows.filter(row => row.inactive === true || row.merged === true).length;
  const unknown = rows.filter(row => row.inactive === null || row.merged === null).length;
  // An unread or incomplete list is never counted as the whole one.
  const unread = snapshots.filter(({ discovery }) => discovery.receivedAt === null);
  const incomplete = unread.length > 0 || snapshots.some(({ discovery }) => discovery.truncated);
  const count = (value: number, partial = incomplete) => unread.length === snapshots.length ? "—" : partial ? `${value}+` : String(value);
  const active = snapshots.filter(({ runtime }) => livePhase(runtime.phase));
  const startedAt = aggregate ? null : active[0]?.runtime.startedAt ?? null;
  const measuredPart = measured.length < rows.length ? t("overview.measured", { count: measured.length, total: rows.length }) : undefined;
  const toggle = (value: WorktreeFilter) => () => show(filter === value ? "all" : value);
  const figures: WorktreeFigure[] = [
    {
      // One project's strip and row name the tree of its server; the figure says how it is.
      id: "server", wideOnly: !aggregate, label: t(aggregate ? "aggregate.servers" : "overview.server"), active: filter === "running", onSelect: toggle("running"),
      value: active.length === 0 ? t("overview.noServer") : aggregate ? String(active.length) : t(`phase.${active[0].runtime.phase}`),
      hint: aggregate ? t("aggregate.projectCount", { count: snapshots.length }) : startedAt ? `${t("project.started")}: ${formatAge(locale, Date.parse(startedAt), now)}` : undefined,
    },
    { id: "worktrees", label: t("overview.worktrees"), value: count(rows.length), active: filter === "all", onSelect: () => show("all") },
    {
      id: "disk", label: t("overview.disk"), active: sort === "size-desc", onSelect: () => { show("all"); changeSort(sort === "size-desc" ? DEFAULT_SORT : "size-desc"); },
      value: measured.length === 0 ? t("overview.unknown") : `${measured.length < rows.length || incomplete ? "≥ " : ""}${bytes(measured.reduce((sum, row) => sum + (row.bytes ?? 0), 0))}`,
      hint: measuredPart,
    },
    {
      id: "review", label: t("overview.review"), value: count(review, incomplete || unknown > 0), active: filter === "review", onSelect: toggle("review"),
      hint: review > 0 ? t("overview.reviewCounts", { inactive, merged }) : undefined,
    },
  ];

  const nothing = rows.length > 0
    ? <ViewEmpty title={t("project.noMatchingWorktrees")} action={<Button size="sm" variant="outline" onClick={() => show("all")}>{t("worktreeLayout.clearFilters")}</Button>} />
    : unread.length === 0 ? <ViewEmpty title={t("project.noWorktree")} />
      : unread.some(({ discovery }) => discovery.loading) ? <ViewLoading shape="table" label={t("discovery.loading")} />
        : unread.some(({ discovery }) => discovery.result === "unavailable") ? <ViewFailed title={t("discovery.unavailable")} onRetry={onRefresh} />
          : <ViewEmpty title={t("discovery.unread")} action={<Button size="sm" onClick={onRefresh}><FolderSearch aria-hidden />{t("discovery.find")}</Button>} />;
  const reads = snapshots.flatMap(({ discovery }) => discovery.receivedAt ?? []);

  const table = (group: WorktreeRowInsight[], index: number) => (
    <table className="w-full table-fixed caption-bottom text-sm @max-3xl:block">
      <colgroup className="@max-3xl:hidden">
        <col /><col className="w-32" /><col className="w-32" /><col className="w-28" /><col className="hidden w-28 @5xl:table-column" /><col className="w-24" /><col className="w-44" />
      </colgroup>
      {/* One heading serves every group on screen; each table still names its columns. */}
      <TableHeader className={index > 0 ? "sr-only" : "@max-3xl:sr-only"}>
        <TableRow className="hover:bg-transparent">
          {([
            [t("project.branch"), ""], [t("project.runtimeState"), ""], [t("overview.changes"), ""], [t("overview.lastCommit"), ""],
            [t("overview.lastLaunch"), "hidden @5xl:table-cell"], [t("overview.size"), "text-right"],
          ] as const).map(([label, className]) => <TableHead key={label} scope="col" title={label} className={cn("h-8 truncate text-xs text-muted-foreground", className)}>{label}</TableHead>)}
          <TableHead scope="col" className="h-8"><span className="sr-only">{t("row.actions")}</span></TableHead>
        </TableRow>
      </TableHeader>
      <TableBody className="@max-3xl:block">
        {group.map(row => {
          const key = rowKey(row);
          return <WorktreeRow key={key} insight={row} view={viewOf(row.snapshot)} aggregate={aggregate} now={now} tabbable={key === tabStop} lettersFree={lettersFree}
            onFocus={() => setActiveKey(key)} onDetails={origin => openDetails(row, origin)} onOpenLogs={logsOf(row.snapshot.project.id)} />;
        })}
      </TableBody>
    </table>
  );

  return (
    <div data-worktree-overview className="@container grid min-w-0 gap-3">
      <WorktreeFigures figures={figures} review={{ inactive, merged, unknown }} measured={measuredPart} onFilter={show} />
      {/* On a phone the refresh shares the line of the search, before the two filters. */}
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <ViewSearch ref={search} aria-label={t("project.searchWorktrees")} placeholder={t("project.searchWorktreesHint")} className="min-w-0 flex-1 basis-56"
          value={query} onChange={event => { setQuery(event.target.value); setPage(0); }}
          onKeyDown={event => { if (event.key === "ArrowDown" && !hasModifier(event) && visible.length > 0) { event.preventDefault(); focusRow(0); } }} />
        <div className="flex max-w-full min-w-0 gap-2 @max-3xl:order-1">
          <FilterSelect icon={ListFilter} label={t("overview.filter")} value={filter} onChange={value => changeFilter(value as WorktreeFilter)} options={FILTERS.map(value => [value, t(`overview.filter.${value}`)] as const)} />
          <FilterSelect icon={ArrowUpDown} className="shrink-0 @max-md:shrink" label={t("overview.sort")} value={sort} onChange={value => changeSort(value as WorktreeSort)} options={worktreeSorts.map(value => [value, t(`overview.sort.${value}`)] as const)} />
        </div>
        <Button variant="outline" size="icon" onClick={onRefresh} disabled={busy || refreshing} aria-label={t("discovery.refresh")} title={t("discovery.refresh")}>
          <RefreshCw className={refreshing ? "animate-spin motion-reduce:animate-none" : undefined} aria-hidden />
        </Button>
      </div>
      <div ref={list} role="region" aria-label={t("project.worktreeTable")} aria-busy={refreshing || undefined} data-worktree-list className="min-w-0" onKeyDown={moveInList}>
        {visible.length === 0 ? nothing : aggregate ? (
          <div className="grid gap-4">
            {groupByProject(visible).map((group, index) => {
              const { project } = group[0].snapshot;
              const { relation } = viewOf(group[0].snapshot);
              return (
                <section key={project.id} data-worktree-group={project.id} aria-labelledby={`${headingId}-${index}`} className="min-w-0 border-b">
                  {/* Below the page's own sticky header. */}
                  <div className="sticky top-[4.25rem] z-10 flex min-h-9 min-w-0 flex-wrap items-center gap-x-2 gap-y-1 border-b bg-background px-2 py-1 @max-3xl:px-3 sm:top-14">
                    <h2 id={`${headingId}-${index}`} className="min-w-0 text-sm font-semibold wrap-anywhere">{project.name}</h2>
                    <span className="font-mono text-xs text-muted-foreground tabular-nums">{results.filter(row => row.snapshot.project.id === project.id).length}</span>
                    {relation === "other" && <Badge variant="outline">{t("registration.claimOtherNoServer")}</Badge>}
                  </div>
                  {table(group, index)}
                </section>
              );
            })}
          </div>
        ) : <div className="overflow-hidden rounded-lg border">{table(visible, 0)}</div>}
      </div>
      <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-2 text-xs text-muted-foreground">
        <p aria-live="polite" aria-atomic="true">
          {results.length > 0 && t("project.worktreeResults", { from: first + 1, to: first + visible.length, count: results.length, total: rows.length })}
        </p>
        {reads.length > 0 && <p>{t("viewState.lastRead", { age: formatAge(locale, Math.min(...reads), now) })}</p>}
        {pages > 1 && (
          <nav aria-label={t("project.worktreePagination")} className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled={currentPage === 0} onClick={() => setPage(currentPage - 1)}>{t("project.previousPage")}</Button>
            <span className="tabular-nums">{t("project.worktreePage", { page: currentPage + 1, pages })}</span>
            <Button variant="outline" size="sm" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>{t("project.nextPage")}</Button>
          </nav>
        )}
      </div>
      <Sheet open={opened !== undefined} onOpenChange={next => { if (!next) setOpenKey(null); }}>
        <SheetContent closeLabel={t("common.close")} className="overflow-y-auto outline-none data-[side=right]:w-full data-[side=right]:sm:max-w-xl motion-reduce:animate-none!"
          // The first control is a copy button; its tooltip would open with the sheet and take the first Escape.
          onOpenAutoFocus={event => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            const origin = detailOrigin.current;
            detailOrigin.current = null;
            const row = [...list.current?.querySelectorAll<HTMLElement>(ROWS) ?? []].find(item => item.dataset.worktreeRow === origin?.key);
            (origin?.element?.isConnected ? origin.element : row ?? search.current)?.focus();
          }}>
          {opened && <WorktreeDetails insight={opened} view={viewOf(opened.snapshot)} now={now} onOpenLogs={openedLogs && (() => { setOpenKey(null); openedLogs(); })} />}
        </SheetContent>
      </Sheet>
    </div>
  );
}
