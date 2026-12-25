"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent } from "react";
import { AlertTriangle, ListFilter, RefreshCw, Square, X } from "lucide-react";
import { FilterSelect } from "@/components/filter-select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Sheet, SheetContent } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Verdict, type VerdictTone } from "@/components/verdict";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import { ViewSearch } from "@/features/commands";
import { offered, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { ConfigurationControls } from "@/features/configuration/use-configuration-session";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { restoreDetailFocus, type DetailReturnTarget } from "@/features/detail-return-focus";
import { FindWorktrees } from "@/features/projects/find-worktrees";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { EnqueueControls } from "./enqueue-test";
import { FailureExcerpt } from "./run-output";
import { RunSheet } from "./run-sheet";
import { RunTable, type TestRow } from "./run-table";
import { testQueueSlots, type TestQueueView } from "./test-activity";
import { TestRunDialog } from "./test-run-dialog";
import { testReadFailureText } from "./test-run-model";
import { testRunFailureMessage, type TestRunSession } from "./test-run-session";
import { latestTestResults, runPlace, runsAvailability, testResults, testsState, type TestsState } from "./test-results-model";
import { useTestsCommands } from "./tests-commands";

const ALL = "__all__";
const NO_FILTERS = { project: ALL, worktree: ALL, preset: ALL, result: ALL, source: ALL, period: ALL };
const PERIOD_DAYS: Readonly<Record<string, number>> = { "24h": 1, "7d": 7, "30d": 30 };
const PAGE = 10;
/** How many failed results show the end of their output: each costs one read. */
const EXCERPTS = 3;
/** How many failing runs the verdict names and opens; it counts the rest. */
const PLACES = 3;
const TONES: Record<TestsState, VerdictTone> = { none: "unknown", failing: "problem", failed: "problem", outdated: "attention", unknown: "unknown", passed: "good" };

/** The time for ages and durations: every second while a run is active. */
function useNow(observedAt: number, active: boolean): number {
  const [now, setNow] = useState(observedAt);
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), active ? 1_000 : 30_000);
    return () => window.clearInterval(timer);
  }, [active]);
  return Math.max(now, observedAt);
}

/**
 * The installation dashboard's test runs (D3-7). Every row is a retained run of `test_run.history_list` that the
 * dashboard read for the registration (`snapshot.tests`). A run's live status and its output (up to 200 lines) are
 * read in its detail; the list itself reads only the end of the output of the newest failed results. Cancelling is
 * `test_run.cancel` of this tab's coordination session, which alone may cancel the runs it enqueued; the controller
 * refuses any other, and the refusal is shown where it was asked. With `runtime:administer` an active run of any
 * session can also be stopped as an administrator (`test_run.admin_stop`). A registration whose tests the session may
 * not read is left out.
 */
export function TestsDashboard({ snapshots: shown, access, aggregate, configurationFor, enqueue, session, onTestsChanged, onDiscover, onShowForm, setError, now: observedAt, queue }: {
  snapshots: ConfiguredSnapshot[]; access: SessionAccess; configurationFor: (registrationId: string) => ConfigurationControls; enqueue: EnqueueControls; session: TestRunSession | null;
  onTestsChanged: () => void; now: number; aggregate: boolean; setError: (message: string | null) => void;
  /** Discovers the worktrees of the named registrations again; the outcome shows in the snapshots. */
  onDiscover: (registrationIds: readonly string[]) => void;
  /** The registration whose test form is open, or null. */
  onShowForm: (registrationId: string | null) => void;
  /** The shared queue, to say when it is paused and how many tests may run at once. */
  queue?: TestQueueView;
}) {
  const { t } = useI18n();
  const snapshots = useMemo(() => shown.filter(({ project: { id } }) => offered(access.project(id, "tests:read"))), [access, shown]);
  const runnable = useMemo(() => snapshots.filter(({ project: { id } }) => offered(access.project(id, "tests:run"))), [access, snapshots]);
  const [view, setView] = useState("latest");
  const [query, setQuery] = useState("");
  const [filters, setFilters] = useState(NO_FILTERS);
  const [page, setPage] = useState(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [formOpen, setFormOpen] = useState(false);
  /** The run whose detail is open, as last listed. */
  const [selection, setSelection] = useState<TestRow | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  /** Set before the first await: a second click before the re-render sends nothing. */
  const cancelPending = useRef(false);
  const sectionRef = useRef<HTMLElement | null>(null);
  const sheetRef = useRef<HTMLDivElement | null>(null);
  const returnFocus = useRef<DetailReturnTarget | null>(null);
  const rows = useMemo(() => testResults(snapshots), [snapshots]);
  useTestsCommands({ runnable, rows, aggregate, enqueue, configurationFor, setError, onRun: useCallback(() => setFormOpen(true), []), onOpen: setSelection });
  const latest = latestTestResults(rows);
  const active = rows.filter((row) => row.active).sort((a, b) => Number(b.result === "running") - Number(a.result === "running") || Date.parse(a.run.queuedAt) - Date.parse(b.run.queuedAt));
  const now = useNow(observedAt, active.length > 0);
  const listed = rows.find((row) => row.run.runId === selection?.run.runId);
  if (listed && selection && listed.run !== selection.run) setSelection(listed);
  // An old active run leaves the list when it ends, behind 50 newer ones: its detail stays. A refused registration's does not.
  const selected = listed ?? (selection && snapshots.some((snapshot) => snapshot.project.id === selection.snapshot.project.id && snapshot.tests.runs !== null) ? selection : undefined);
  // A detail the data closed stays closed: runs that return open nothing, and read no output, by themselves.
  if (selection && !selected) setSelection(null);
  // A registration whose runs were never read shows no counts; one read before keeps them, possibly stale.
  const unread = snapshots.filter((snapshot) => snapshot.tests.failure !== null && snapshot.tests.runs === null);
  const stale = snapshots.filter((snapshot) => snapshot.tests.failure !== null && snapshot.tests.runs !== null);
  /** Until something was read, the failures and the loading state stand without zero counts or an empty list beside them. */
  const availability = runsAvailability(snapshots);
  const truncated = snapshots.some((snapshot) => snapshot.tests.truncated);

  const { project, worktree, preset, result, source, period } = filters;
  const normalized = query.trim().toLowerCase();
  const matching = (view === "latest" ? latest : rows).filter((row) =>
    (project === ALL || row.snapshot.project.id === project)
    && (worktree === ALL || JSON.stringify([row.snapshot.project.id, row.run.worktreePath]) === worktree)
    && (preset === ALL || row.run.presetId === preset)
    && (result === ALL || result === "active" && row.active || result === "failures" && row.failed || result === row.result)
    && (source === ALL || source === "unverified" && !row.active && row.freshness !== "current" || source === "current" && row.freshness === "current")
    && (period === ALL || Date.parse(row.run.queuedAt) >= now - PERIOD_DAYS[period] * 86_400_000)
    && `${row.snapshot.project.name} ${row.branch ?? ""} ${row.run.worktreePath} ${row.presetName} ${row.run.sourceIdentity.head ?? ""}`.toLowerCase().includes(normalized));
  const pages = Math.max(1, Math.ceil(matching.length / PAGE));
  const currentPage = Math.min(page, pages - 1);
  const entries = matching.slice(currentPage * PAGE, currentPage * PAGE + PAGE);
  const activeFilters = Object.values(filters).filter((value) => value !== ALL).length;
  const change = (part: Partial<typeof NO_FILTERS>) => { setFilters({ ...filters, ...part }); setPage(0); };
  const show = (nextView: string, part: Partial<typeof NO_FILTERS> = {}) => { setView(nextView); setQuery(""); setFilters({ ...NO_FILTERS, ...part }); setPage(0); };
  const excerpts = view === "latest" && session
    ? new Set(entries.filter((row) => row.failed && row.run.startedAt && offered(access.project(row.snapshot.project.id, "logs:read"))).slice(0, EXCERPTS).map((row) => row.run.runId))
    : new Set<string>();

  const cancel = async (runId: string) => {
    if (!session || cancelPending.current) return;
    cancelPending.current = true;
    setCancelling(runId);
    try { await session.write("test_run.cancel", { runId }, t("tests.cancelRequested")); }
    catch (cause) { setError(testRunFailureMessage(cause, t("projectManage.failure.failed"))); }
    finally { cancelPending.current = false; setCancelling(null); }
  };
  const open = (row: TestRow, event: MouseEvent<HTMLButtonElement>) => {
    returnFocus.current = { button: event.currentTarget, identity: event.currentTarget.dataset.detailIdentity! };
    setSelection(row);
  };
  const stopFor = (row: TestRow) => (row.active && offered(access.project(row.snapshot.project.id, "tests:run")) ? (
    <Button variant="outline" size="xs" aria-label={t("tests.cancelFor", { name: row.presetName, branch: runPlace(row) })} disabled={cancelling !== null || !session} onClick={() => void cancel(row.run.runId)}>
      <Square aria-hidden />{t("common.cancel")}
    </Button>
  ) : null);
  const table = { aggregate, now, onOpen: open, stopFor };

  /** The code the verdict is about: the project's selected worktree, or everything shown. */
  const focus = aggregate ? undefined : snapshots[0]?.project;
  const scoped = focus?.selectedWorktreePath ? latest.filter((row) => row.run.worktreePath === focus.selectedWorktreePath) : latest;
  const scope = !focus ? t("projectSwitcher.all")
    : snapshots[0].worktrees.find((tree) => tree.path === focus.selectedWorktreePath)?.branch ?? focus.selectedWorktreePath?.split("/").filter(Boolean).at(-1) ?? focus.name;
  const { state, rows: deciding } = testsState(scoped, !unread.length && !stale.length);
  const names = [...new Set(deciding.map((row) => row.presetName))];
  // Where the scope is not a worktree already, a failure says which one, and opens there.
  const places = (state === "failing" || state === "failed") && !focus?.selectedWorktreePath ? deciding : [];
  const cause = places.length && state === "failed" ? t("testView.verdict.failedUnknown") : state !== "unknown" ? null : deciding[0]?.reasons[0] ? t(`testView.reason.${deciding[0].reasons[0]}`) : t("tests.stale");

  const counts = [
    { label: t("testView.running"), count: active.filter((r) => r.result === "running").length, pressed: view === "history" && result === "running", action: () => show("history", { result: "running" }) },
    { label: t("testView.queued"), count: active.filter((r) => r.result === "queued").length, pressed: view === "history" && result === "queued", action: () => show("history", { result: "queued" }) },
    { label: t("testView.failed"), count: latest.filter((r) => r.failed).length, problem: true, pressed: view === "latest" && result === "failures", action: () => show("latest", { result: "failures" }) },
    { label: t("testView.unverified"), hint: t("testView.outdatedHint"), count: latest.filter((r) => r.freshness !== "current").length, pressed: view === "latest" && source === "unverified", action: () => show("latest", { source: "unverified" }) },
  ];
  const options = (values: readonly (readonly [string, string])[]) => [[ALL, t("testView.all")] as const, ...values];

  if (shown.length > 0 && snapshots.length === 0) return <p data-tests-denied className="rounded-lg border p-4 text-sm text-muted-foreground">{t("accountTests.denied")}</p>;
  const runTest = runnable.length ? <TestRunDialog open={formOpen} onOpenChange={setFormOpen} snapshots={runnable} configurationFor={configurationFor} enqueue={enqueue} onShow={onShowForm} onDiscover={onDiscover} /> : null;
  return <section ref={sectionRef} data-tests-dashboard className="min-w-0 space-y-5" aria-label={t("tests.tab")}>
    {availability === "ready"
      ? <div data-tests-verdict={state}><Verdict tone={TONES[state]} action={runTest} text={<>
          {places.length ? t(state === "failing" ? "testView.verdict.failingIn" : "testView.verdict.failedIn", { scope })
            : t(`testView.verdict.${state}`, { scope, presets: names.length > 3 ? `${names.slice(0, 3).join(", ")} +${names.length - 3}` : names.join(", ") })}
          {places.length ? <span data-tests-places className="mt-0.5 flex flex-wrap gap-x-5 text-sm font-normal">
            {places.slice(0, PLACES).map((row) => (
              <button key={row.run.runId} type="button" data-detail-identity={JSON.stringify(["verdict", row.snapshot.project.id, row.run.runId])} onClick={(event) => open(row, event)}
                className="group min-h-6 max-w-full rounded-sm text-left break-words outline-none focus-visible:ring-2 focus-visible:ring-ring">
                <span className="font-medium underline decoration-muted-foreground/50 underline-offset-4 group-hover:decoration-current">{row.presetName}</span>{" "}
                <span className="text-muted-foreground">{aggregate ? `${row.snapshot.project.name} · ` : ""}{runPlace(row)}</span>
              </button>
            ))}
            {places.length > PLACES ? <span className="inline-flex min-h-6 items-center text-muted-foreground">{t("testView.verdict.more", { count: places.length - PLACES })}</span> : null}
          </span> : null}
          {cause && <span className="block text-sm font-normal text-muted-foreground">{cause}</span>}
        </>} /></div>
      : <div className="flex justify-end">{runTest}</div>}
    {/* The trees name the branches of the runs and tell whether a run saw the current code. */}
    <FindWorktrees snapshots={snapshots.filter(({ tests }) => tests.runs?.length)} onDiscover={onDiscover} />
    {unread.length ? <div data-test-runs-unread className="space-y-2">{unread.map(({ project: { id, name }, tests }) => (
      <ViewFailed key={id} title={t("tests.runsUnread", { name })} detail={testReadFailureText(tests.failure!, t)} onRetry={onTestsChanged} />
    ))}</div> : null}
    {stale.length ? <Alert variant="warning" role="status" data-test-runs-failure><AlertTriangle aria-hidden /><AlertDescription className="flex flex-wrap items-start justify-between gap-2">
      <ul className="space-y-1">{stale.map((snapshot) => <li key={snapshot.project.id}>{t("tests.runsFailure", { name: snapshot.project.name })} {testReadFailureText(snapshot.tests.failure!, t)}</li>)}</ul>
      <Button variant="ghost" size="xs" onClick={onTestsChanged}><RefreshCw aria-hidden />{t("viewState.refresh")}</Button>
    </AlertDescription></Alert> : null}
    {availability === "loading" ? <div data-tests-loading><ViewLoading shape="table" label={t("testView.loading")} /></div> : availability === "unread" ? null : <>
      <div className="flex flex-wrap gap-2" data-test-metrics>{counts.map(({ label, count, pressed, action, hint, problem }) => {
        const button = <Button key={label} variant="outline" size="sm" aria-pressed={pressed} className={cn("font-normal", pressed && "border-primary bg-primary/10")} onClick={action}>
          <span className="text-muted-foreground">{label}</span> <span className={cn("font-mono font-medium tabular-nums", problem && count > 0 && "text-destructive")}>{count}</span>
        </Button>;
        return hint ? <Tooltip key={label}><TooltipTrigger asChild>{button}</TooltipTrigger><TooltipContent>{hint}</TooltipContent></Tooltip> : button;
      })}</div>
      <section aria-labelledby="tests-active" className="space-y-2" data-tests-active>
        <div className="flex min-h-7 flex-wrap items-center justify-between gap-x-3 gap-y-1">
          <h3 id="tests-active" className="text-sm font-medium">{t("testView.active")}{queue?.status ? <span className="ml-2 font-mono text-xs font-normal text-muted-foreground">{queue.status.running}/{testQueueSlots(queue.status)}</span> : null}</h3>
          {active.length > 5 ? <Button variant="ghost" size="sm" onClick={() => show("history", { result: "active" })}>{t("testView.showQueue")} ({active.length})</Button> : null}
        </div>
        {queue?.status && !queue.status.admissionAvailable ? <Alert variant="warning" data-tests-queue-blocked><AlertTriangle aria-hidden /><AlertDescription>{t("tests.queueBlocked")}</AlertDescription></Alert> : null}
        {active.length ? <RunTable {...table} rows={active.slice(0, 5)} group="active" /> : <p className="text-sm text-muted-foreground">{t("testView.noActive")}</p>}
      </section>
      <Tabs value={view} onValueChange={(next) => { setView(next); setPage(0); }} className="gap-3">
        <div className="flex flex-wrap items-center gap-2">
          <TabsList><TabsTrigger value="latest">{t("testView.latest")}</TabsTrigger><TabsTrigger value="history">{t("testView.history")}</TabsTrigger></TabsList>
          <ViewSearch aria-label={t("testView.search")} value={query} onChange={(e) => { setQuery(e.target.value); setPage(0); }} placeholder={t("testView.searchHint")} className="min-w-0 flex-1 basis-56" />
          <Button variant="outline" className="md:hidden" aria-expanded={filtersOpen} aria-controls="test-extra-filters" onClick={() => setFiltersOpen(!filtersOpen)}><ListFilter aria-hidden />{t("layout.filters")}{activeFilters ? ` (${activeFilters})` : ""}</Button>
        </div>
        <div id="test-extra-filters" className={cn("flex-wrap items-center gap-2 md:flex", filtersOpen ? "flex" : "hidden")}>
          {aggregate ? <FilterSelect label={t("aggregate.project")} value={project} onChange={(value) => change({ project: value, worktree: ALL })} options={options(snapshots.map((s) => [s.project.id, s.project.name]))} /> : null}
          <FilterSelect label={t("testView.worktree")} value={worktree} onChange={(value) => change({ worktree: value })} options={options([...new Map(rows.filter((r) => project === ALL || r.snapshot.project.id === project).map((r) => [JSON.stringify([r.snapshot.project.id, r.run.worktreePath]), `${aggregate ? `${r.snapshot.project.name} · ` : ""}${runPlace(r)}`]))])} />
          <FilterSelect label={t("tests.preset")} value={preset} onChange={(value) => change({ preset: value })} options={options([...new Map(rows.map((r) => [r.run.presetId, r.presetName]))])} />
          <FilterSelect label={t("testView.result")} value={result} onChange={(value) => change({ result: value })} options={options([
            ...(["queued", "running", "passed", "failed", "timed_out", "cancelled", "interrupted"] as const).map((value) => [value, t(`testPhase.${value}`)] as const),
            ["active", t("testView.activeFilter")], ["failures", t("testView.failed")],
          ])} />
          <FilterSelect label={t("testView.sourceFilter")} value={source} onChange={(value) => change({ source: value })} options={options([["current", t("testView.source.current")], ["unverified", t("testView.unverified")]])} />
          <FilterSelect label={t("testView.period")} value={period} onChange={(value) => change({ period: value })} options={options((["24h", "7d", "30d"] as const).map((value) => [value, t(`testView.${value}`)] as const))} />
          {activeFilters ? <Button variant="ghost" size="sm" onClick={() => change(NO_FILTERS)}><X aria-hidden />{t("testView.clearFilters")}</Button> : null}
        </div>
        {(["latest", "history"] as const).map((tab) => <TabsContent key={tab} value={tab} className="space-y-3">
          {entries.length ? <RunTable {...table} rows={entries} group={tab} below={(row) => (session && excerpts.has(row.run.runId) ? <FailureExcerpt session={session} runId={row.run.runId} /> : null)} />
            : rows.length ? <ViewEmpty title={t("testView.noResults")} action={activeFilters || query ? <Button variant="outline" size="sm" onClick={() => show(view)}>{t("testView.clearFilters")}</Button> : undefined} />
            : <ViewEmpty title={t("accountTests.none")} />}
        </TabsContent>)}
        <div className="flex flex-wrap items-center justify-between gap-3">
          <p className="text-xs text-muted-foreground"><span aria-live="polite">{t("testView.results", { from: matching.length ? currentPage * PAGE + 1 : 0, to: Math.min(matching.length, currentPage * PAGE + PAGE), count: matching.length })}</span> · {t(truncated ? "testView.windowTruncated" : "testView.windowHint")}</p>
          <nav aria-label={t("testView.resultPages")} className="flex items-center gap-2"><Button size="sm" variant="outline" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>{t("project.previousPage")}</Button><span className="font-mono text-xs tabular-nums">{currentPage + 1} / {pages}</span><Button size="sm" variant="outline" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>{t("project.nextPage")}</Button></nav>
        </div>
      </Tabs>
    </>}
    <Sheet open={!!selected} onOpenChange={(isOpen) => { if (!isOpen) setSelection(null); }}>
      <SheetContent ref={sheetRef} closeLabel={t("common.close")} className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-2xl"
        // The output's button is on screen and stays through every state of the run; without the right to the output, the status's.
        onOpenAutoFocus={(event) => { event.preventDefault(); (sheetRef.current?.querySelector<HTMLElement>("[data-test-output-read]:enabled") ?? sheetRef.current?.querySelector<HTMLElement>("[data-test-status-refresh]:enabled") ?? sheetRef.current)?.focus({ preventScroll: true }); }}
        onCloseAutoFocus={(event) => { event.preventDefault(); restoreDetailFocus(sectionRef.current, returnFocus.current); returnFocus.current = null; }}>
        {selected ? <RunSheet row={selected} listed={listed !== undefined} now={now} session={session} onDiscover={onDiscover} onChanged={onTestsChanged}
          administer={offered(access.project(selected.snapshot.project.id, "runtime:administer"))}
          mayCancel={offered(access.project(selected.snapshot.project.id, "tests:run"))} mayReadOutput={offered(access.project(selected.snapshot.project.id, "logs:read"))}
          runAgain={offered(access.project(selected.snapshot.project.id, "tests:run")) && !selected.reasons.includes("missing_worktree")
            ? { row: selected, enqueue, mappingVersion: configurationFor(selected.snapshot.project.id).mappingVersion(selected.snapshot.project.id), onQueued: () => setSelection(null) } : null} />
        : null}
      </SheetContent>
    </Sheet>
  </section>;
}
