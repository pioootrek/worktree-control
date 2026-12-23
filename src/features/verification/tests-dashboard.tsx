"use client";

import { useId, useRef, useState, type MouseEvent } from "react";
import { Activity, AlertTriangle, Clock3, ListFilter, LoaderCircle, RefreshCw, ShieldQuestion, Square } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import type { Mutate } from "@/features/control-client";
import { useI18n } from "@/i18n/provider";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { ConfigurationControls } from "@/features/configuration/use-configuration-session";
import { restoreDetailFocus, type DetailReturnTarget } from "@/features/detail-return-focus";
import { TestRunDialog, type EnqueueControls } from "./test-run-dialog";
import { TestRunLiveDetail } from "./test-run-detail";
import { testReadFailureText } from "./test-run-model";
import { testRunFailureMessage, type TestRunSession } from "./test-run-session";
import { latestTestResults, testDuration, testResults, type TestResult } from "./test-results-model";

const ALL = "__all__";
type Row = TestResult<ConfiguredSnapshot>;

function currentCodeState(row: Row) {
  if (row.freshness !== "unknown") return row.freshness;
  return row.worktree?.dirty && !row.worktree.statusError
    ? row.snapshot.metadata?.status === "fresh" ? "local" : "localLastRead"
    : "unknown";
}
const shortWorktree = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;

/**
 * The installation dashboard's test runs (D3-7). Every row is a retained run of `test_run.history_list` that the
 * dashboard read for the registration (`snapshot.tests`): ids, preset, phase, outcome, timestamps and the source
 * identity only. A run's live status and its output are read separately, in its detail, and only there. Cancelling is
 * `test_run.cancel` of this tab's coordination session, which alone may cancel the runs it enqueued; the controller
 * refuses any other, and the refusal is shown where it was asked. The installation dashboard holds full authority, so
 * an active run of any session can also be stopped as an administrator (`test_run.admin_stop`).
 */
export function TestsDashboard({ snapshots, aggregate, configuration, enqueue, session, onTestsChanged, mutate, setError, now }: {
  snapshots: ConfiguredSnapshot[]; configuration: ConfigurationControls; enqueue: EnqueueControls; session: TestRunSession | null;
  onTestsChanged: () => void; now: number; aggregate: boolean; mutate: Mutate; setError: (message: string | null) => void;
}) {
  const { t, locale } = useI18n();
  const [view, setView] = useState("latest");
  const [query, setQuery] = useState("");
  const [project, setProject] = useState(ALL);
  const [worktree, setWorktree] = useState(ALL);
  const [preset, setPreset] = useState(ALL);
  const [result, setResult] = useState(ALL);
  const [source, setSource] = useState(ALL);
  const [period, setPeriod] = useState(ALL);
  const [page, setPage] = useState(0);
  const [filtersOpen, setFiltersOpen] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [cancelling, setCancelling] = useState<string | null>(null);
  const [refreshing, setRefreshing] = useState<string | null>(null);
  const [refreshError, setRefreshError] = useState<string | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const returnFocus = useRef<DetailReturnTarget | null>(null);
  const rows = testResults(snapshots);
  const latest = latestTestResults(rows);
  const active = rows.filter((row) => row.active).sort((a, b) => Number(b.result === "running") - Number(a.result === "running") || Date.parse(a.run.queuedAt) - Date.parse(b.run.queuedAt));
  const selected = rows.find((row) => row.run.runId === selectedId);
  const selectedCodeState = selected ? currentCodeState(selected) : "unknown";
  const selectedNeedsRefresh = selected?.reasons.some((reason) => ["metadata_missing", "metadata_stale", "metadata_unavailable", "status_error", "current_dirty"].includes(reason));
  // A registration whose runs were never read shows no counts; one read before keeps them, possibly stale.
  const unread = snapshots.filter((snapshot) => snapshot.tests.failure !== null && snapshot.tests.runs === null);
  const stale = snapshots.filter((snapshot) => snapshot.tests.failure !== null && snapshot.tests.runs !== null);
  const loading = snapshots.length > 0 && snapshots.every((snapshot) => snapshot.tests.runs === null && snapshot.tests.failure === null);
  /** Nothing was ever read: the failures stand alone, without zero counts or an empty list beside them. */
  const unknown = snapshots.length > 0 && unread.length === snapshots.length;
  /** Set before the first await: a second click before the re-render sends nothing. */
  const cancelPending = useRef(false);
  const truncated = snapshots.some((snapshot) => snapshot.tests.truncated);
  const label = (row: Row) => row.branch ?? shortWorktree(row.run.worktreePath);
  const normalized = query.trim().toLowerCase();
  const days = period === "24h" ? 1 : period === "7d" ? 7 : period === "30d" ? 30 : null;
  const filtered = (view === "latest" ? latest : rows).filter((row) =>
    (project === ALL || row.snapshot.project.id === project)
    && (worktree === ALL || JSON.stringify([row.snapshot.project.id, row.run.worktreePath]) === worktree)
    && (preset === ALL || row.run.presetId === preset)
    && (result === ALL || result === "active" && row.active || result === "failures" && row.failed || result === row.result)
    && (source === ALL || source === "unverified" && !row.active && row.freshness !== "current" || source === "current" && row.freshness === "current")
    && (!days || Date.parse(row.run.queuedAt) >= now - days * 86400000)
    && `${row.snapshot.project.name} ${row.branch ?? ""} ${row.run.worktreePath} ${row.presetName} ${row.run.sourceIdentity.head ?? ""}`.toLowerCase().includes(normalized));
  const pages = Math.max(1, Math.ceil(filtered.length / 10));
  const currentPage = Math.min(page, pages - 1);
  const activeFilters = [project, worktree, preset, result, source, period].filter((value) => value !== ALL).length;
  const change = (setter: (value: string) => void) => (value: string) => { setter(value); setPage(0); };
  const metric = (nextView: string, nextResult = ALL, nextSource = ALL) => {
    setView(nextView); setResult(nextResult); setSource(nextSource); setQuery(""); setProject(ALL); setWorktree(ALL); setPreset(ALL); setPeriod(ALL); setPage(0);
  };
  const cancel = async (runId: string) => {
    if (!session || cancelPending.current) return;
    cancelPending.current = true;
    setCancelling(runId);
    try { await session.write("test_run.cancel", { runId }, t("tests.cancelRequested")); }
    catch (cause) { setError(testRunFailureMessage(cause, t("projectManage.failure.failed"))); }
    finally { cancelPending.current = false; setCancelling(null); }
  };
  const refresh = async (id: string, name: string) => {
    setRefreshing(id);
    setRefreshError(null);
    try { await mutate(`/api/projects/${id}/metadata/refresh`, {}, t("metadata.refreshed", { name })); }
    catch (cause) { setRefreshError(cause instanceof Error ? cause.message : String(cause)); }
    finally { setRefreshing(null); }
  };
  const atRun = (row: Row) => t(row.sourceAtRun === "not_started" ? "testView.notStarted" : row.sourceAtRun === "unfinished" ? "testView.sourceUnfinished" : `testSource.${row.sourceAtRun}`);
  const relevance = (row: Row) => t(`testView.source.${currentCodeState(row)}`);
  const reason = (row: Row) => row.reasons.map((item) => t(`testView.reason.${item}`)).find((text) => text !== relevance(row)) ?? null;
  const metrics = [
    { label: t("testView.running"), count: active.filter((r) => r.result === "running").length, icon: Activity, selected: view === "history" && result === "running", action: () => metric("history", "running") },
    { label: t("testView.queued"), count: active.filter((r) => r.result === "queued").length, icon: Clock3, selected: view === "history" && result === "queued", action: () => metric("history", "queued") },
    { label: t("testView.failed"), count: latest.filter((r) => r.failed).length, icon: AlertTriangle, selected: view === "latest" && result === "failures", action: () => metric("latest", "failures") },
    { label: t("testView.unverified"), hint: t("testView.outdatedHint"), count: latest.filter((r) => r.freshness !== "current").length, icon: ShieldQuestion, selected: view === "latest" && source === "unverified", action: () => metric("latest", ALL, "unverified") },
  ];
  const open = (row: Row) => (event: MouseEvent<HTMLButtonElement>) => {
    returnFocus.current = { button: event.currentTarget, identity: event.currentTarget.dataset.detailIdentity! };
    setRefreshError(null);
    setSelectedId(row.run.runId);
  };
  const cancelButton = (row: Row) => (row.active ? <Button variant="ghost" size="icon-sm" aria-label={t("tests.cancelFor", { name: row.presetName, branch: label(row) })} disabled={cancelling !== null || !session} onClick={() => void cancel(row.run.runId)}><Square aria-hidden /></Button> : null);
  const table = (entries: Row[], group: "active" | "latest" | "history") => <><div className="space-y-2 min-[1440px]:hidden">
    {entries.length ? entries.map((row) => <article key={row.run.runId} data-test-result className="rounded-lg border p-3">
      <div className="flex items-start justify-between gap-2"><div className="min-w-0"><p className="break-words font-medium">{row.presetName}</p><p className="break-all text-xs text-muted-foreground">{aggregate ? `${row.snapshot.project.name} · ` : ""}{label(row)}</p></div><Badge variant="outline" className={row.failed ? "shrink-0 text-destructive" : "shrink-0"}>{t(`testPhase.${row.result}`)}</Badge></div>
      <p className="mt-2 text-xs text-muted-foreground">{t("testView.atRun")}: {atRun(row)}</p><p className="text-xs text-muted-foreground">{t("testView.currentCode")}: {relevance(row)}{reason(row) ? ` · ${reason(row)}` : ""}</p>
      <div className="mt-2 flex items-center justify-between gap-2"><span className="text-xs text-muted-foreground">{new Date(row.run.queuedAt).toLocaleString(locale)}</span><div className="flex gap-1"><Button variant="outline" size="sm" data-detail-identity={JSON.stringify([group, row.snapshot.project.id, row.run.runId])} aria-label={t("testView.detailsFor", { name: row.presetName, branch: label(row) })} onClick={open(row)}>{t("row.details")}</Button>{cancelButton(row)}</div></div>
    </article>) : <p className="rounded-lg border p-4 text-sm text-muted-foreground">{t("testView.noResults")}</p>}
  </div><div className="hidden min-w-0 overflow-hidden rounded-lg border min-[1440px]:block">
    <Table className="min-w-[960px]">
      <TableHeader><TableRow>{aggregate ? <TableHead>{t("aggregate.project")}</TableHead> : null}<TableHead>{t("tests.preset")}</TableHead><TableHead>{t("testView.worktree")}</TableHead><TableHead>{t("testView.result")}</TableHead><TableHead>{t("testView.source")}</TableHead><TableHead>{t("testView.date")}</TableHead><TableHead>{t("testView.duration")}</TableHead><TableHead className="text-right">{t("row.actions")}</TableHead></TableRow></TableHeader>
      <TableBody>{entries.map((row) => <TableRow key={row.run.runId}>
        {aggregate ? <TableCell className="max-w-36 truncate" title={row.snapshot.project.name}>{row.snapshot.project.name}</TableCell> : null}
        <TableCell className="max-w-52 truncate font-medium" title={row.run.presetId}>{row.presetName}</TableCell>
        <TableCell className="max-w-56"><p className="truncate font-mono text-xs" title={row.run.worktreePath}>{label(row)}</p>{row.run.sourceIdentity.head ? <p className="text-xs text-muted-foreground">{t("testView.observedRevision")}: {row.run.sourceIdentity.head.slice(0, 8)}</p> : null}</TableCell>
        <TableCell><Badge variant="outline" className={row.result === "passed" ? "text-success-foreground" : row.failed ? "text-destructive" : "text-muted-foreground"}>{t(`testPhase.${row.result}`)}</Badge></TableCell>
        <TableCell><p className="text-xs text-muted-foreground">{t("testView.atRun")}: {atRun(row)}</p><Badge variant="secondary" className={row.freshness === "current" ? "text-success-foreground" : "text-muted-foreground"}>{t("testView.currentCode")}: {relevance(row)}</Badge>{reason(row) ? <p className="mt-1 text-xs text-muted-foreground">{reason(row)}</p> : null}</TableCell>
        <TableCell className="whitespace-nowrap text-xs text-muted-foreground">{new Date(row.run.queuedAt).toLocaleString(locale === "pl" ? "pl-PL" : "en-GB", { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" })}</TableCell>
        <TableCell className="whitespace-nowrap font-mono text-xs">{testDuration(row.run, now)}</TableCell>
        <TableCell><div className="flex justify-end gap-1"><Button variant="ghost" size="sm" data-detail-identity={JSON.stringify([group, row.snapshot.project.id, row.run.runId])} aria-label={t("testView.detailsFor", { name: row.presetName, branch: label(row) })} onClick={open(row)}>{t("row.details")}</Button>{cancelButton(row)}</div></TableCell>
      </TableRow>)}{!entries.length ? <TableRow><TableCell colSpan={aggregate ? 8 : 7} className="h-24 text-center text-muted-foreground">{t("testView.noResults")}</TableCell></TableRow> : null}</TableBody>
    </Table>
  </div></>;
  return <section ref={sectionRef} data-tests-dashboard className="min-w-0 space-y-5" aria-label={t("tests.tab")}>
    <div className="flex flex-wrap items-center justify-between gap-3"><p className="text-sm text-muted-foreground">{t("testView.lead")}</p><TestRunDialog snapshots={snapshots} configuration={configuration} enqueue={enqueue} /></div>
    {unread.length ? <Alert variant="destructive" data-test-runs-unread><AlertTriangle aria-hidden /><AlertDescription>
      <ul className="space-y-1">{unread.map((snapshot) => <li key={snapshot.project.id}>{t("tests.runsUnread", { name: snapshot.project.name })} {testReadFailureText(snapshot.tests.failure!, t)}</li>)}</ul>
    </AlertDescription></Alert> : null}
    {stale.length ? <Alert variant="warning" role="status" data-test-runs-failure><AlertTriangle aria-hidden /><AlertDescription>
      <ul className="space-y-1">{stale.map((snapshot) => <li key={snapshot.project.id}>{t("tests.runsFailure", { name: snapshot.project.name })} {testReadFailureText(snapshot.tests.failure!, t)}</li>)}</ul>
    </AlertDescription></Alert> : null}
    {loading ? <p role="status" className="flex items-center gap-2 rounded-lg border p-4 text-sm text-muted-foreground" data-tests-loading><LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />{t("testView.loading")}</p> : unknown ? null : <>
    <div className="grid grid-cols-2 gap-2 lg:grid-cols-4" data-test-metrics>{metrics.map(({ label: text, count, icon: Icon, action, hint, selected: pressed }) => {
      const button = <Button variant="outline" aria-pressed={pressed} className={`h-auto min-h-14 w-full justify-between gap-2 whitespace-normal px-3 py-2 text-left ${pressed ? "border-primary/60 bg-primary/10" : ""}`} onClick={action}><span className="flex min-w-0 items-center gap-1.5 text-xs text-muted-foreground"><Icon className="size-4 shrink-0" aria-hidden />{text}</span><span className="font-semibold tabular-nums">{count}</span></Button>;
      return hint ? <Tooltip key={text}><TooltipTrigger asChild>{button}</TooltipTrigger><TooltipContent>{hint}</TooltipContent></Tooltip> : <div key={text}>{button}</div>;
    })}</div>
    {active.length ? <Card className="gap-0 py-3 shadow-none"><CardContent className="space-y-3"><div className="flex items-center justify-between gap-3"><h3 className="font-semibold">{t("testView.active")}</h3>{active.length > 5 ? <Button variant="ghost" size="sm" onClick={() => metric("history", "active")}>{t("testView.showQueue")} ({active.length})</Button> : null}</div>{table(active.slice(0, 5), "active")}</CardContent></Card> : <p className="text-xs text-muted-foreground">{t("testView.noActive")}</p>}
    <Tabs value={view} onValueChange={change(setView)}>
      <TabsList><TabsTrigger value="latest">{t("testView.latest")}</TabsTrigger><TabsTrigger value="history">{t("testView.history")}</TabsTrigger></TabsList>
      <div className="mt-3 flex flex-wrap items-end gap-3">
        <div className="min-w-0 flex-1 basis-60 space-y-2"><Label htmlFor="test-search">{t("testView.search")}</Label><Input id="test-search" type="search" value={query} onChange={(e) => change(setQuery)(e.target.value)} placeholder={t("testView.searchHint")} /></div>
        <Button variant="outline" className="md:hidden" aria-expanded={filtersOpen} aria-controls="test-extra-filters" onClick={() => setFiltersOpen(!filtersOpen)}><ListFilter aria-hidden />{t("layout.filters")}{activeFilters ? ` (${activeFilters})` : ""}</Button>
        <div id="test-extra-filters" className={`${filtersOpen ? "flex" : "hidden"} w-full flex-wrap items-end gap-3 md:flex`}>
        {aggregate ? <Filter label={t("aggregate.project")} value={project} onChange={(v) => { change(setProject)(v); setWorktree(ALL); }} options={snapshots.map((s) => [s.project.id, s.project.name])} /> : null}
        <Filter label={t("testView.worktree")} value={worktree} onChange={change(setWorktree)} options={[...new Map(rows.filter((r) => project === ALL || r.snapshot.project.id === project).map((r) => [JSON.stringify([r.snapshot.project.id, r.run.worktreePath]), `${aggregate ? r.snapshot.project.name + " · " : ""}${label(r)}`])).entries()]} />
        <Filter label={t("tests.preset")} value={preset} onChange={change(setPreset)} options={[...new Map(rows.map((r) => [r.run.presetId, r.presetName])).entries()]} />
        <Filter label={t("testView.result")} value={result} onChange={change(setResult)} options={(["queued", "running", "passed", "failed", "timed_out", "cancelled", "interrupted"] as const).map((v) => [v, t(`testPhase.${v}`)]).concat([["active", t("testView.activeFilter")], ["failures", t("testView.failed")]])} />
        <Filter label={t("testView.sourceFilter")} value={source} onChange={change(setSource)} options={[["current", t("testView.source.current")], ["unverified", t("testView.unverified")]]} />
        <Filter label={t("testView.period")} value={period} onChange={change(setPeriod)} options={(["24h", "7d", "30d"] as const).map((v) => [v, t(`testView.${v}`)])} />
        </div>
      </div>
      <p className="my-2 text-xs text-muted-foreground">{t(truncated ? "testView.windowTruncated" : "testView.windowHint")}</p>
      {(["latest", "history"] as const).map((tab) => <TabsContent key={tab} value={tab}>{table(filtered.slice(currentPage * 10, currentPage * 10 + 10), tab)}</TabsContent>)}
      <div className="mt-3 flex flex-wrap items-center justify-between gap-3"><p className="text-xs text-muted-foreground" aria-live="polite">{t("testView.results", { from: filtered.length ? currentPage * 10 + 1 : 0, to: Math.min(filtered.length, currentPage * 10 + 10), count: filtered.length })}</p><nav aria-label={t("testView.resultPages")} className="flex items-center gap-2"><Button size="sm" variant="outline" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>{t("project.previousPage")}</Button><span className="text-xs">{currentPage + 1} / {pages}</span><Button size="sm" variant="outline" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>{t("project.nextPage")}</Button></nav></div>
    </Tabs>
    </>}
    <Sheet open={!!selected} onOpenChange={(isOpen) => { if (!isOpen) setSelectedId(null); }}>
      <SheetContent closeLabel={t("common.close")} className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl" onCloseAutoFocus={(event) => { event.preventDefault(); restoreDetailFocus(sectionRef.current, returnFocus.current); returnFocus.current = null; }}>
        {selected ? <><SheetHeader className="pr-12"><SheetTitle className="break-all">{selected.presetName}</SheetTitle><SheetDescription>{t("testView.detailsDescription")}</SheetDescription></SheetHeader><div className="space-y-5 px-4 pb-6">
          <p className="break-all text-sm">{selected.snapshot.project.name} · {label(selected)}</p>
          <div className="space-y-2"><p>{t("testView.result")}: <Badge variant="outline" className={selected.failed ? "text-destructive" : selected.result === "passed" ? "text-success-foreground" : ""}>{t(`testPhase.${selected.result}`)}</Badge>{selected.run.exitCode !== null ? <span className="ml-2 text-sm text-muted-foreground">{t("tests.exitCode", { code: selected.run.exitCode })}</span> : null}</p><p>{t("testView.atRun")}: {atRun(selected)}</p><p>{t("testView.currentCode")}: <Badge variant="secondary" className={selected.freshness === "current" ? "text-success-foreground" : ""}>{t(`testView.source.${selectedCodeState}`)}</Badge></p>{selected.reasons.length ? <div className="space-y-1 text-sm text-muted-foreground"><p className="font-medium text-foreground">{t("testView.why")}</p><ul className="list-disc space-y-1 pl-5">{selected.reasons.map((item) => <li key={item}>{t(`testView.reasonDetail.${item}`)}</li>)}</ul></div> : null}<p className="text-xs text-muted-foreground">{t("testView.freshnessNote")}</p></div>
          <div className="space-y-1 break-all text-xs"><p>{selected.run.worktreePath}</p>{selected.run.sourceIdentity.head ? <p>{t("testView.observedRevision")}: <span className="font-mono">{selected.run.sourceIdentity.head}</span></p> : null}{selected.worktree?.head ? <p>{t("testView.currentRevision")}: <span className="font-mono">{selected.worktree.head}</span></p> : null}<p>{t("testView.date")}: {new Date(selected.run.queuedAt).toLocaleString(locale)}</p><p>{t("testView.duration")}: {testDuration(selected.run, now)}</p></div>
          {selectedNeedsRefresh ? <div className="space-y-2"><Button variant="outline" size="sm" disabled={refreshing !== null} onClick={() => void refresh(selected.snapshot.project.id, selected.snapshot.project.name)}><RefreshCw aria-hidden />{t("metadata.refresh")}</Button>{refreshError ? <p role="alert" className="text-sm text-destructive">{refreshError}</p> : null}</div> : null}
          {/* Keyed by run: status and output of another run never show here; a new session reads them again. */}
          <TestRunLiveDetail key={selected.run.runId} session={session} entry={selected.run} administer onChanged={onTestsChanged} />
          <details className="space-y-3"><summary className="cursor-pointer text-sm">{t("project.technicalDetails")}</summary><p className="break-all font-mono text-xs">{selected.run.runId}</p><p>{t("testView.rawPhase")}: {t(`testPhase.${selected.run.phase}`)}</p>{selected.run.sourceReasonCodes.length ? <p className="break-all font-mono text-xs">{selected.run.sourceReasonCodes.join(", ")}</p> : null}</details>
        </div></> : null}
      </SheetContent>
    </Sheet>
  </section>;
}

function Filter({ label, value, onChange, options }: { label: string; value: string; onChange: (value: string) => void; options: string[][] }) {
  const id = useId();
  const { t } = useI18n();
  return <div className="w-44 max-w-full space-y-2"><Label htmlFor={id}>{label}</Label><Select value={value} onValueChange={onChange}><SelectTrigger id={id} className="w-full"><SelectValue /></SelectTrigger><SelectContent><SelectItem value={ALL}>{t("testView.all")}</SelectItem>{options.map(([key, text]) => <SelectItem key={key} value={key}>{text}</SelectItem>)}</SelectContent></Select></div>;
}
