"use client";

import { useEffect, useId, useMemo, useRef, useState } from "react";
import { AlertTriangle, GitCompareArrows, ListFilter, RefreshCw, X } from "lucide-react";
import { FilterSelect } from "@/components/filter-select";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import { type Command, useCommands } from "@/features/commands";
import { offered, presetParts, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { restoreDetailFocus, type DetailReturnTarget } from "@/features/detail-return-focus";
import type { Hint } from "@/features/projects/project-management-model";
import type { TestRunSession } from "@/features/verification/test-run-session";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { TelemetryCoverage as TestHistoryCoverage, TelemetryEntry as TestSummaryEntry } from "./telemetry-types";
import { RunComparison } from "./run-comparison";
import { RunDetail } from "./run-detail";
import type { TelemetryRequestError } from "./telemetry-client";
import {
  activeFilterCount, ATTRIBUTIONS, formatBytes, formatCpu, formatDuration, PERIODS, presetLabel, PROCESS_OUTCOMES, runFacts, worktreeLabel, type Period, type TelemetryFilters,
} from "./telemetry-model";
import { CommandBadge, SourceBadge, Value } from "./telemetry-parts";
import { TelemetrySummary } from "./telemetry-summary";
import { useTelemetry } from "./use-telemetry";

const ALL = "__all__";

/**
 * Run analysis for one registration, from the registry's history, metrics and comparison (D3-7). Aggregate scope has
 * no project-wide history operation. Without a session (the dashboard is still binding its tab), or without access
 * to the registration's tests, nothing is read.
 */
export function TelemetryDashboard({ snapshot, aggregate, session, access = "unknown" }: {
  snapshot: ConfiguredSnapshot | undefined; aggregate: boolean; session: TestRunSession | null;
  /** Whether the session may read the registration's tests (`tests:read`). */
  access?: Hint;
}) {
  const { t } = useI18n();
  if (aggregate || !snapshot) {
    return <section data-analysis-dashboard aria-label={t("analysis.title")} className="space-y-1 rounded-lg border p-4">
      <h2 className="text-sm font-medium">{t("analysis.chooseProject")}</h2>
      <p className="text-sm text-muted-foreground">{t("analysis.chooseProjectHint")}</p>
    </section>;
  }
  if (!offered(access)) return <p data-analysis-denied className="rounded-lg border p-4 text-sm text-muted-foreground">{t("accountTests.denied")}</p>;
  if (!session) {
    return <section data-analysis-dashboard aria-label={t("analysis.title")} className="space-y-2 rounded-lg border p-4">
      <p className="text-sm text-muted-foreground">{t("dashboard.sessionPending")}</p>
    </section>;
  }
  return <TelemetryView key={snapshot.project.id} registrationId={snapshot.project.id} presets={snapshot.presets} worktrees={snapshot.worktrees} session={session} />;
}

/** The level of the analysis' section headings; nested ones go one level deeper. */
export type AnalysisHeadingLevel = 3 | 5;

/**
 * The analysis of one registration, for either dashboard: `presets` and `worktrees` only name the filter options
 * (a run outside them is still listed under its own path and preset ID). Key it by the registration. Its DOM IDs are
 * its own, so two registrations' analyses can be open on one page; `headingLevel` fits it under the page's outline.
 */
export function TelemetryView({ registrationId, presets, worktrees, session, headingLevel = 3, onRefused }: {
  registrationId: string;
  presets: Pick<NonNullable<ConfiguredSnapshot["presets"]>, "worktrees"> | null;
  worktrees: readonly { path: string; branch: string | null }[];
  session: TestRunSession;
  headingLevel?: AnalysisHeadingLevel;
  /** Access was refused by a read of this analysis: an owner showing the registration's runs reads them again. */
  onRefused?: () => void;
}) {
  const { t, locale } = useI18n();
  const state = useTelemetry({ registrationId, session, onRefused });
  const { filters, metrics, history } = state;
  const ids = useId();
  const filtersId = `${ids}-filters`, runsId = `${ids}-runs`;
  const Heading = `h${headingLevel}` as const;
  // A detail opened under an earlier session or access is closed: it is shown only for the generation that opened it.
  const [opened, setDetail] = useState<{ entry: TestSummaryEntry; generation: number } | null>(null);
  const detail = opened?.generation === state.generation ? opened.entry : null;
  const [filtersOpen, setFiltersOpen] = useState(false);
  const sectionRef = useRef<HTMLElement>(null);
  const runsHeading = useRef<HTMLHeadingElement>(null);
  const compareButton = useRef<HTMLButtonElement>(null);
  const returnFocus = useRef<DetailReturnTarget | null>(null);
  const pendingPageFocus = useRef(false);

  useEffect(() => {
    if (history.loading || !pendingPageFocus.current) return;
    pendingPageFocus.current = false;
    runsHeading.current?.focus({ preventScroll: true });
    runsHeading.current?.scrollIntoView({ block: "start" });
  }, [history.loading, history.key]);

  const changeFilters = (next: Partial<TelemetryFilters>) => { setDetail(null); state.setFilters(next); };
  const page = (move: () => void) => { pendingPageFocus.current = true; move(); };
  const errorMessage = (error: TelemetryRequestError) => error.kind === "forbidden" ? t("analysis.error.forbidden")
    : t("analysis.error.failed", { message: error.message || t("tests.read.failed") });

  const items = history.data?.items ?? [];
  const presetIds = new Set([...(presets?.worktrees ?? []).flatMap((group) => group.presets.map((preset) => preset.id)), ...[...items, ...state.selected].map((entry) => entry.summary.presetId)]);
  if (filters.presetId) presetIds.add(filters.presetId);
  const worktreeOptions = new Map<string, string>(worktrees.map((worktree) => [worktree.path, worktree.branch ?? worktreeLabel(worktree.path)]));
  for (const entry of [...items, ...state.selected]) if (!worktreeOptions.has(entry.summary.worktreePath)) worktreeOptions.set(entry.summary.worktreePath, worktreeLabel(entry.summary.worktreePath));
  if (filters.worktreePath && !worktreeOptions.has(filters.worktreePath)) worktreeOptions.set(filters.worktreePath, worktreeLabel(filters.worktreePath));
  const worktreeName = (path: string) => worktreeOptions.get(path) ?? worktreeLabel(path);
  const activeFilters = activeFilterCount(filters);
  const dateTime = (value: string) => new Date(value).toLocaleString(locale === "pl" ? "pl-PL" : "en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
  const selectedIds = new Set(state.selected.map((entry) => entry.summary.runId));
  const selectionFull = state.selected.length >= 2;
  useAnalysisCommands({ comparable: state.selected.length === 2, filtered: activeFilters > 0, compare: state.compare, clearFilters: state.clearFilters });

  const openDetail = (entry: TestSummaryEntry, button: HTMLButtonElement) => {
    returnFocus.current = { button, identity: button.dataset.detailIdentity! };
    setDetail({ entry, generation: state.generation });
  };
  const closeComparison = () => { state.closeComparison(); requestAnimationFrame(() => compareButton.current?.focus()); };

  const options = (values: readonly (readonly [string, string])[]) => [[ALL, t("testView.all")] as const, ...values];

  return <section ref={sectionRef} data-analysis-dashboard aria-label={t("analysis.title")} className="min-w-0 space-y-6">
    <div className="flex flex-wrap items-center gap-2" data-analysis-toolbar>
      {/* Every period is a choice, so none is marked as a filter that narrows the list. */}
      <FilterSelect label={t("analysis.period")} value={filters.period} className="border-input" onChange={(value) => changeFilters({ period: value as Period })} options={PERIODS.map((period) => [period, t(`testView.${period}`)] as const)} />
      <Button variant="outline" className="md:hidden" aria-expanded={filtersOpen} aria-controls={filtersId} onClick={() => setFiltersOpen(!filtersOpen)}><ListFilter aria-hidden />{t("layout.filters")}{activeFilters ? ` (${activeFilters})` : ""}</Button>
      <div id={filtersId} className={cn("w-full flex-wrap items-center gap-2 md:flex md:w-auto", filtersOpen ? "flex" : "hidden")}>
        <FilterSelect label={t("tests.preset")} value={filters.presetId ?? ALL} onChange={(value) => changeFilters({ presetId: value === ALL ? null : value })} options={options([...presetIds].map((id) => {
          const { name, adapter } = presetParts(id);
          return [id, adapter ? `${name} · ${adapter}` : name];
        }))} />
        <FilterSelect label={t("testView.worktree")} value={filters.worktreePath ?? ALL} onChange={(value) => changeFilters({ worktreePath: value === ALL ? null : value })} options={options([...worktreeOptions])} />
        <FilterSelect label={t("analysis.commandResult")} value={filters.processOutcome ?? ALL} onChange={(value) => changeFilters({ processOutcome: value === ALL ? null : value as TelemetryFilters["processOutcome"] })} options={options(PROCESS_OUTCOMES.map((outcome) => [outcome, outcome === "unknown" ? t("analysis.command.unknown") : t(`testPhase.${outcome}`)]))} />
        <FilterSelect label={t("analysis.sourceCheck")} value={filters.attribution ?? ALL} onChange={(value) => changeFilters({ attribution: value === ALL ? null : value as TelemetryFilters["attribution"] })} options={options(ATTRIBUTIONS.map((source) => [source, t(`analysis.source.${source}`)]))} />
        {activeFilters ? <Button variant="ghost" size="sm" onClick={state.clearFilters}><X aria-hidden />{t("analysis.clearFilters")}</Button> : null}
      </div>
      <div className="ml-auto flex items-center gap-2">
        <p className="text-xs text-muted-foreground" aria-live="polite">{metrics.loading ? t("analysis.loading") : t("analysis.asOf", { time: new Date(state.anchor).toLocaleTimeString(locale, { hour: "2-digit", minute: "2-digit" }) })}</p>
        <Button variant="outline" size="sm" onClick={state.refresh} disabled={metrics.loading && !metrics.stale}><RefreshCw aria-hidden className={metrics.loading ? "animate-spin motion-reduce:animate-none" : undefined} />{t("analysis.refresh")}</Button>
      </div>
    </div>

    {metrics.error ? <ErrorPanel message={errorMessage(metrics.error)} retry={metrics.error.kind === "forbidden" ? null : state.refresh} />
      : metrics.data ? <div aria-busy={metrics.loading} className={cn("space-y-4 transition-opacity motion-reduce:transition-none", metrics.stale && "opacity-60")}>
        {metrics.data.selection.truncated ? <p className="flex items-start gap-2 text-sm text-warning-foreground"><AlertTriangle className="mt-0.5 size-4 shrink-0" aria-hidden />{t("analysis.truncated", { limit: metrics.data.selection.scanLimit.toLocaleString(locale) })}</p> : null}
        {/* Without a match the list below says so. */}
        {metrics.data.selection.matched === 0 ? null
          : <TelemetrySummary metrics={metrics.data} newest={state.newest} filters={filters} setFilters={changeFilters} headingLevel={headingLevel} />}
      </div> : <ViewLoading shape="figures" label={t("analysis.loading")} />}

    <section aria-labelledby={runsId} className="space-y-3" data-analysis-runs>
      <Heading id={runsId} ref={runsHeading} tabIndex={-1} className="scroll-mt-20 text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">{t("analysis.runs")}</Heading>

      <div className="flex min-h-7 flex-wrap items-center gap-2 text-xs" data-analysis-compare-bar>
        {state.selected.length ? state.selected.map((entry) => {
          const name = `${presetLabel(entry.summary.presetId)} · ${dateTime(entry.summary.queuedAt)}`;
          return <span key={entry.summary.runId} className="inline-flex max-w-full items-center gap-1 rounded-md bg-primary/10 pl-2">
            <span className="truncate">{name}</span>
            <Button variant="ghost" size="icon-xs" aria-label={t("analysis.removeSelection", { name })} onClick={() => state.toggle(entry)}><X aria-hidden /></Button>
          </span>;
        }) : <span className="text-muted-foreground">{t("analysis.selectHint")}</span>}
        <span className="text-muted-foreground" aria-live="polite">{t("analysis.selectedCount", { count: state.selected.length })}</span>
        <div className="ml-auto flex gap-2">
          {state.selected.length ? <Button variant="ghost" size="sm" onClick={state.clearSelection}>{t("analysis.clearSelection")}</Button> : null}
          <Button ref={compareButton} variant={state.selected.length === 2 ? "default" : "outline"} size="sm" disabled={state.selected.length !== 2} onClick={() => void state.compare()}><GitCompareArrows aria-hidden />{t("analysis.compare.action")}</Button>
        </div>
      </div>

      {state.comparison ? <RunComparison state={state.comparison} onClose={closeComparison} errorMessage={errorMessage} worktreeName={worktreeName} headingLevel={headingLevel} /> : null}

      {history.error ? <ErrorPanel message={errorMessage(history.error)} retry={history.error.kind === "forbidden" ? null : state.refresh} />
        : history.loading ? <ViewLoading shape="table" label={t("analysis.loadingRuns")} />
          : !items.length ? <EmptyPage scanned={history.data?.selection.scanned ?? 0} more={!!history.data?.nextCursor} first={history.pageIndex === 0} filtered={activeFilters > 0} onMore={() => page(state.goNext)} />
            : <RunList items={items} worktreeName={worktreeName} dateTime={dateTime} selectedIds={selectedIds} selectionFull={selectionFull} onToggle={state.toggle} onOpen={openDetail} />}

      {history.data && (history.pageIndex > 0 || history.data.nextCursor) ? <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground">{t("analysis.pageScan", { page: history.pageIndex + 1, scanned: history.data.selection.scanned })}{history.data.selection.scanLimitReached ? ` · ${t("analysis.scanLimit")}` : ""}</p>
        <nav aria-label={t("analysis.pages")} className="flex items-center gap-2">
          <Button size="sm" variant="outline" disabled={history.pageIndex === 0 || history.loading} onClick={() => page(state.goPrevious)}>{t("project.previousPage")}</Button>
          <span className="font-mono text-xs tabular-nums">{history.pageIndex + 1}</span>
          <Button size="sm" variant="outline" disabled={!history.data.nextCursor || history.loading} onClick={() => page(state.goNext)}>{t("analysis.olderRuns")}</Button>
        </nav>
      </div> : null}
    </section>

    {/* The read reaches a minute past the anchor for the controller's clock; the window is named as of the anchor. */}
    <div className="space-y-1 text-xs text-muted-foreground">
      <p>{t("analysis.window", { from: dateTime(state.filter.from), to: dateTime(new Date(state.anchor).toISOString()) })}</p>
      {metrics.data ? <CoverageLine coverage={metrics.data.coverage} /> : null}
    </div>

    <Sheet open={!!detail} onOpenChange={(open) => { if (!open) setDetail(null); }}>
      <SheetContent closeLabel={t("common.close")} className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-2xl" onCloseAutoFocus={(event) => { event.preventDefault(); restoreDetailFocus(sectionRef.current, returnFocus.current); returnFocus.current = null; }}>
        {detail ? <RunDetail entry={detail} worktree={worktreeName(detail.summary.worktreePath)} selected={selectedIds.has(detail.summary.runId)} selectionFull={selectionFull} onToggleSelection={() => state.toggle(detail)} /> : null}
      </SheetContent>
    </Sheet>
  </section>;
}

/** What the palette offers in the Analysis view, with the functions of its buttons. */
function useAnalysisCommands({ comparable, filtered, compare, clearFilters }: {
  /** Two runs are selected. */
  comparable: boolean; filtered: boolean; compare: () => Promise<void>; clearFilters: () => void;
}) {
  const { t } = useI18n();
  useCommands("view", useMemo(() => {
    const commands: Command[] = [{
      id: "analysis.compare", title: t("analysis.palette.compare"), icon: GitCompareArrows, run: () => void compare(),
      ...(comparable ? {} : { disabled: t("analysis.palette.selectTwo") }),
    }];
    if (filtered) commands.push({ id: "analysis.clearFilters", title: t("analysis.clearFilters"), icon: X, run: clearFilters });
    return commands;
  }, [clearFilters, comparable, compare, filtered, t]));
}

/** Below this width a run is a wrapped line: its name and choice first, the other cells after them, each with its label. */
const CELL = "p-0 text-xs text-muted-foreground @4xl:table-cell @4xl:px-2 @4xl:py-1.5";

function RunList({ items, worktreeName, dateTime, selectedIds, selectionFull, onToggle, onOpen }: {
  items: readonly TestSummaryEntry[]; worktreeName: (path: string) => string; dateTime: (value: string) => string;
  selectedIds: ReadonlySet<string>; selectionFull: boolean; onToggle: (entry: TestSummaryEntry) => void; onOpen: (entry: TestSummaryEntry, button: HTMLButtonElement) => void;
}) {
  const { t, locale } = useI18n();
  const head = (key: TranslationKey, className?: string) => <TableHead className={cn("h-8 text-xs font-normal text-muted-foreground", className)}>{t(key)}</TableHead>;
  const figure = (label: TranslationKey, text: string | null) => <TableCell className={cn(CELL, "@4xl:text-right")}><span className="@4xl:hidden">{t(label)} </span><Value text={text} className="font-mono" /></TableCell>;
  return <div className="@container min-w-0"><div className="overflow-hidden rounded-lg border">
    <Table className="block @4xl:table @4xl:table-fixed">
      <TableHeader className="hidden @4xl:table-header-group"><TableRow className="hover:bg-transparent">
        <TableHead className="w-10"><span className="sr-only">{t("analysis.compareColumn")}</span></TableHead>
        {head("tests.preset")}{head("copy.name.branch")}{head("analysis.commandResult", "w-36")}{head("analysis.sourceCheck", "w-44")}
        {head("analysis.duration.totalMs", "w-24 text-right")}{head("analysis.peakMemoryShort", "w-28 text-right")}{head("analysis.peakCpuShort", "w-24 text-right")}{head("analysis.queued", "w-32")}
      </TableRow></TableHeader>
      <TableBody className="block @4xl:table-row-group">{items.map((entry) => {
        const { summary } = entry;
        const facts = runFacts(summary);
        const { resources, durations } = summary.telemetry;
        const name = presetLabel(summary.presetId), time = dateTime(summary.queuedAt), selected = selectedIds.has(summary.runId);
        return <TableRow key={summary.runId} data-analysis-run data-selected={selected || undefined} className="relative flex flex-wrap items-center gap-x-3 gap-y-1 px-3 py-2 data-[selected]:bg-primary/5 @4xl:table-row">
          {/* Above the line's own button, which covers the whole line. */}
          <TableCell className="relative z-10 p-0 @4xl:table-cell @4xl:py-1.5 @4xl:pl-3">
            <Checkbox checked={selected} disabled={!selected && selectionFull} onCheckedChange={() => onToggle(entry)} aria-label={t("analysis.selectRun", { name, time })} />
          </TableCell>
          <TableCell className="basis-[calc(100%-2rem)] p-0 @4xl:table-cell @4xl:px-2 @4xl:py-1.5">
            <button type="button" data-detail-identity={summary.runId} title={`${summary.presetId}\n${summary.worktreePath}`} aria-label={t("analysis.detailsFor", { name, time })} onClick={(event) => onOpen(entry, event.currentTarget)}
              className="block min-h-6 max-w-full truncate text-left font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset">{name}</button>
          </TableCell>
          <TableCell className={cn(CELL, "max-w-full truncate font-mono")}>{worktreeName(summary.worktreePath)}</TableCell>
          <TableCell className={CELL}><CommandBadge result={facts.command} />{summary.exitCode ? <span className="ml-1.5">{t("analysis.exitCode", { code: summary.exitCode })}</span> : null}</TableCell>
          <TableCell className={cn(CELL, "whitespace-normal")}><SourceBadge source={facts.source} />
            {facts.note === "source_overrode_command" || facts.note === "finalization_overrode_command" ? <p className="mt-1 text-warning-foreground">{t(facts.note === "source_overrode_command" ? "analysis.runFailedBySource" : "analysis.note.finalization_overrode_command")}</p> : null}</TableCell>
          {figure("analysis.duration.totalMs", formatDuration(durations.totalMs, locale))}
          {figure("analysis.peakMemoryShort", formatBytes(resources?.peakSampledRssBytes))}
          {figure("analysis.peakCpuShort", formatCpu(resources?.peakSampledCpuPercent, locale))}
          <TableCell className={CELL}><time dateTime={summary.queuedAt}>{time}</time></TableCell>
        </TableRow>;
      })}</TableBody>
    </Table>
  </div></div>;
}

function EmptyPage({ scanned, more, first, filtered, onMore }: { scanned: number; more: boolean; first: boolean; filtered: boolean; onMore: () => void }) {
  const { t } = useI18n();
  return <div data-analysis-empty className="rounded-lg border">
    <ViewEmpty title={more ? t("analysis.emptyPageMore", { scanned }) : first ? filtered ? t("analysis.emptyFiltered") : t("analysis.empty") : t("analysis.noMoreRuns")}
      action={more ? <Button variant="outline" size="sm" onClick={onMore}>{t("analysis.continueOlder")}</Button> : undefined} />
  </div>;
}

function CoverageLine({ coverage }: { coverage: TestHistoryCoverage }) {
  const { t, locale } = useI18n();
  const days = Math.round(coverage.policy.maxAgeMs / 86_400_000);
  return <div className="space-y-1" data-analysis-coverage>
    <p>{t("analysis.coverage", { records: coverage.records.toLocaleString(locale), oldest: coverage.oldestQueuedAt ? new Date(coverage.oldestQueuedAt).toLocaleDateString(locale) : "—", days, limit: coverage.policy.perProjectRecords.toLocaleString(locale) })}</p>
    {coverage.evicted > 0 ? <p className="text-warning-foreground">{t("analysis.evicted", { count: coverage.evicted.toLocaleString(locale) })}</p> : null}
    {coverage.maintenancePending ? <p>{t("analysis.maintenancePending")}</p> : null}
  </div>;
}

function ErrorPanel({ message, retry }: { message: string; retry: (() => void) | null }) {
  return retry ? <ViewFailed title={message} onRetry={retry} />
    : <p role="alert" className="flex items-start gap-2 rounded-lg border px-3 py-2.5 text-sm"><AlertTriangle className="mt-0.5 size-4 shrink-0 text-destructive" aria-hidden />{message}</p>;
}
