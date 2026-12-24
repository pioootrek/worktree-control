"use client";

import { AlertTriangle } from "lucide-react";
import { useRef, useState } from "react";

import { FilterSelect } from "@/components/filter-select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Value } from "@/components/value";
import { Verdict } from "@/components/verdict";
import { ViewEmpty, ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { offered, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import type { SessionAccess } from "@/features/dashboard/session-access";
import { restoreDetailFocus, type DetailReturnTarget } from "@/features/detail-return-focus";
import { useChangeRevision } from "@/features/events/live-changes";
import { McpSessionsPanel } from "@/features/mcp/mcp-sessions-panel";
import type { McpDiagnosticsRead } from "@/features/mcp/session-summary";
import { FindWorktrees } from "@/features/projects/find-worktrees";
import { READ_FAILURE_KEYS } from "@/features/projects/project-management-model";
import { viewOf, type RegistrationViews } from "@/features/projects/registry-claims";
import { ResourceMonitor } from "@/features/runtime/resource-monitor";
import { registrationTarget } from "@/features/system/system-model";
import { SystemFailure, type SystemSession } from "@/features/system/system-session";
import { useSystemRead } from "@/features/system/use-system-read";
import { useI18n } from "@/i18n/provider";
import { bytes, cacheBlock, currentMetrics, resourceVerdict, runtimeActive, storageRows, sumKnown, treesUnread, type StorageRow } from "./resource-summary";
import { percent, ServersTable, StorageTable, worktreeName, type DetailKind, type OpenDetail } from "./resource-tables";
import { WorktreeStoragePanel } from "./worktree-storage-panel";

const ALL = "__all__";
const PAGE_SIZE = 10;
const descending = (a: number | null, b: number | null) => a === null ? b === null ? 0 : 1 : b === null ? -1 : b - a;
const BLOCK_TEXTS = {
  active: "storage.stopBeforeDelete", reserved: "storage.releaseBeforeDelete", scanning: "storage.waitBeforeDelete",
  tests: "resourceView.testsBlock", missing: "resourceView.missingBlock",
} as const;

export function ResourcesDashboard({ snapshots, access, aggregate, session, view, setView, diagnostics, refreshDiagnostics, onDiscover, views }: {
  view: string; setView: (value: string) => void;
  /** With both, the MCP sessions keep their tab here; the System view shows them otherwise. */
  diagnostics?: McpDiagnosticsRead; refreshDiagnostics?: () => void;
  snapshots: ConfiguredSnapshot[]; access: SessionAccess; aggregate: boolean; session: SystemSession | null;
  onDiscover: (registrationIds: readonly string[]) => void;
  /** The registry's view of each registration's claim: the worktree it pins blocks the cache's deletion. */
  views: RegistrationViews;
}) {
  const { t, locale } = useI18n();
  const [query, setQuery] = useState("");
  const [project, setProject] = useState(ALL);
  const [status, setStatus] = useState(ALL);
  const [sort, setSort] = useState("total");
  const [page, setPage] = useState(0);
  const [selection, setSelection] = useState<{ kind: DetailKind; key: string } | null>(null);
  const sectionRef = useRef<HTMLElement | null>(null);
  const focusReturn = useRef<DetailReturnTarget | null>(null);

  const sessions = diagnostics && refreshDiagnostics && offered(access.installation("diagnostics:read")) ? { read: diagnostics, refresh: refreshDiagnostics } : null;
  const tab = view === "servers" || view === "sessions" && sessions ? view : "storage";
  const order = tab === "servers" ? sort === "cpu" || sort === "name" ? sort : "ram" : ["next", "modules", "name"].includes(sort) ? sort : "total";
  const readable = snapshots.filter(({ project: { id } }) => offered(access.project(id, "storage:read")));
  const rows = storageRows(readable);
  const active = snapshots.filter(runtimeActive);
  const measured = snapshots.filter(currentMetrics);
  const unread = snapshots.filter((snapshot) => snapshot.storageFailure !== null);

  const textMatches = (text: string) => text.toLowerCase().includes(query.trim().toLowerCase());
  const size = ({ storage }: StorageRow) => order === "next" ? storage.nextBytes : order === "modules" ? storage.nodeModulesBytes : storage.totalBytes;
  const diskRows = rows.filter((row) => (project === ALL || row.snapshot.project.id === project)
    && textMatches(`${row.snapshot.project.name} ${row.worktree.branch} ${row.worktree.path}`)
    && (status === ALL || status === "next" && (row.storage.nextBytes ?? 0) > 0 || status === "missing" && row.storage.totalBytes === null || status === "scanning" && ["pending", "scanning"].includes(row.storage.status)))
    .sort((a, b) => (order === "name" ? (a.worktree.branch ?? a.worktree.path).localeCompare(b.worktree.branch ?? b.worktree.path) : descending(size(a), size(b))) || a.key.localeCompare(b.key));
  const use = (snapshot: ConfiguredSnapshot) => !currentMetrics(snapshot) ? null : order === "cpu" ? snapshot.runtime.resources.cpuPercent : snapshot.runtime.resources.currentRssBytes;
  const serverRows = snapshots.filter((snapshot) => (project === ALL || snapshot.project.id === project)
    && textMatches(`${snapshot.project.name} ${snapshot.runtime.worktreePath ?? ""} ${snapshot.worktrees.find((w) => w.path === snapshot.runtime.worktreePath)?.branch ?? ""}`)
    && (status === ALL || status === "active" && runtimeActive(snapshot) || status === "stopped" && !runtimeActive(snapshot)))
    .sort((a, b) => (order === "name" ? 0 : descending(use(a), use(b))) || a.project.name.localeCompare(b.project.name));
  const count = tab === "storage" ? diskRows.length : serverRows.length;
  const pages = Math.max(1, Math.ceil(count / PAGE_SIZE));
  const currentPage = Math.min(page, pages - 1);
  const first = currentPage * PAGE_SIZE;
  const narrowed = query.trim() !== "" || project !== ALL || status !== ALL;

  const selectedRow = selection?.kind === "storage" ? rows.find((row) => row.key === selection.key) : undefined;
  const selectedServer = selection?.kind === "servers" ? snapshots.find((s) => s.project.id === selection.key) : undefined;
  const selectedSnapshot = selectedRow?.snapshot ?? selectedServer;
  const selectedPath = selectedRow?.worktree.path ?? selectedServer?.runtime.worktreePath;

  const changeView = (value: string) => { setView(value); setPage(0); setStatus(ALL); setSort(value === "storage" ? "total" : "ram"); };
  const clearFilters = () => { setQuery(""); setProject(ALL); setStatus(ALL); setPage(0); };
  const open: OpenDetail = (button, kind, key) => { focusReturn.current = { button, identity: button.dataset.detailIdentity! }; setSelection({ kind, key }); };

  const target = (row: StorageRow) => registrationTarget(row.snapshot.project.id, viewOf(views, row.snapshot.project.id).mappingVersion);
  const refresh = async (row: StorageRow, worktreePath: string) => {
    if (!session) throw new SystemFailure(t("dashboard.sessionPending"), false);
    await session.write("storage.refresh", { ...target(row), worktreePath }, result => t(result.outcome === "queued" ? "storage.refreshQueued" : "storage.alreadyPending"));
  };
  const deleteCache = async (row: StorageRow, worktreePath: string) => {
    if (!session) throw new SystemFailure(t("dashboard.sessionPending"), false);
    await session.write("storage.cache_delete", { ...target(row), worktreePath, cache: "next" }, result => t(result.removed ? "storage.deleted" : "storage.nothingToDelete"));
  };
  const block = selectedRow ? cacheBlock(selectedRow, viewOf(views, selectedRow.snapshot.project.id).claimWorktreePath) : null;
  const blockText = block && t(BLOCK_TEXTS[block]);

  const state = resourceVerdict(snapshots);
  const known = (values: (number | null)[]) => values.filter((value) => value !== null).length;
  const figure = (label: string, values: (number | null)[], format: (value: number | null) => string, coverage: "resourceView.serverCoverage" | "resourceView.diskCoverage", total: number, hint?: string) => ({
    label, value: format(sumKnown(values)),
    hint: [known(values) < total ? t(coverage, { measured: known(values), total }) : null, hint].filter(Boolean).join(" · ") || undefined,
  });
  const figures = [
    ...(active.length ? [
      figure(t("resources.memoryNow"), measured.map((s) => s.runtime.resources.currentRssBytes), bytes, "resourceView.serverCoverage", active.length),
      figure(t("resources.cpu"), measured.map((s) => s.runtime.resources.cpuPercent), (value) => percent(value, locale), "resourceView.serverCoverage", active.length, t("resourceView.cpuHint")),
    ] : []),
    ...(rows.length ? [
      figure(t("overview.disk"), rows.map((row) => row.storage.totalBytes), bytes, "resourceView.diskCoverage", rows.length),
      { label: ".next", value: bytes(sumKnown(rows.map((row) => row.storage.nextBytes))), hint: t("resourceView.nextHint") },
    ] : []),
  ];

  const nothing = narrowed
    ? <ViewEmpty title={t("resourceView.empty")} action={<Button size="sm" variant="outline" onClick={clearFilters}>{t("resourceView.clearFilters")}</Button>} />
    : tab === "servers" ? <ViewEmpty title={t("resourceView.noProjects")} />
      : readable.some(({ discovery }) => discovery.loading) ? <ViewLoading shape="table" />
        : readable.some(treesUnread) ? <ViewEmpty title={t("resourceView.treesUnread")} description={t("resourceView.treesUnreadHint")} action={<Button size="sm" onClick={() => onDiscover(readable.filter(treesUnread).map(({ project }) => project.id))}>{t("discovery.find")}</Button>} />
          : <ViewEmpty title={t("resourceView.noWorktrees")} />;

  return <section ref={sectionRef} data-resources-dashboard className="min-w-0 space-y-6" aria-label={t("dashboard.navResources")}>
    <div data-resource-metrics>
      <Verdict tone={state.tone} text={state.sentences.map(({ key, values }) => t(key, values)).join(" ")} figures={figures} />
    </div>
    {unread.length ? <Alert variant="warning" data-storage-unread><AlertTriangle aria-hidden /><AlertDescription>
      <ul className="space-y-1">{unread.map(({ project: { id, name }, storageFailure }) => <li key={id}>{t("resourceView.storageUnread", { name })} {t(READ_FAILURE_KEYS[storageFailure!])}</li>)}</ul>
    </AlertDescription></Alert> : null}
    <Tabs value={tab} onValueChange={changeView}>
      <TabsList>
        <TabsTrigger value="storage">{t("storage.tab")} ({rows.length})</TabsTrigger>
        <TabsTrigger value="servers">{t("resourceView.servers")} ({snapshots.length})</TabsTrigger>
        {sessions && <TabsTrigger value="sessions">{t("mcpSessions.tab")}</TabsTrigger>}
      </TabsList>
      {tab !== "sessions" && <div className="my-3 flex flex-wrap items-center gap-2">
        <Input type="search" data-view-search aria-label={t("resourceView.search")} placeholder={t("resourceView.searchHint")} className="min-w-0 flex-1 basis-60" value={query} onChange={(event) => { setQuery(event.target.value); setPage(0); }} />
        {aggregate && <FilterSelect label={t("aggregate.project")} value={project} onChange={(value) => { setProject(value); setPage(0); }} options={[[ALL, t("testView.all")], ...snapshots.map((s) => [s.project.id, s.project.name] as const)]} />}
        <FilterSelect label={t("overview.filter")} value={status} onChange={(value) => { setStatus(value); setPage(0); }} options={[[ALL, t("testView.all")], ...(tab === "storage"
          ? [["next", t("resourceView.withNext")], ["missing", t("resourceView.unmeasured")], ["scanning", t("resourceView.scanning")]] as const
          : [["active", t("resourceView.active")], ["stopped", t("resourceView.stopped")]] as const)]} />
        <FilterSelect label={t("overview.sort")} value={order} onChange={(value) => { setSort(value); setPage(0); }} options={tab === "storage"
          ? [["total", t("resourceView.largest")], ["next", t("resourceView.largestNext")], ["modules", t("resourceView.largestModules")], ["name", t("resourceView.name")]]
          : [["ram", t("resourceView.mostRam")], ["cpu", t("resourceView.mostCpu")], ["name", t("resourceView.name")]]} />
      </div>}
      {sessions && <TabsContent value="sessions" className="mt-4"><McpSessionsPanel {...sessions} /></TabsContent>}
      <TabsContent value="storage">
        {count > 0 && <div className="mb-3 empty:hidden"><FindWorktrees snapshots={readable} onDiscover={onDiscover} /></div>}
        {count ? <StorageTable rows={diskRows.slice(first, first + PAGE_SIZE)} largest={Math.max(1, ...diskRows.map((row) => row.storage.totalBytes ?? 0))} aggregate={aggregate} onOpen={open} /> : nothing}
      </TabsContent>
      <TabsContent value="servers">
        {count ? <ServersTable rows={serverRows.slice(first, first + PAGE_SIZE)} onOpen={open} scale={{
          memory: Math.max(1, ...measured.flatMap(({ runtime: { resources } }) => [resources.currentRssBytes ?? 0, resources.warningThresholdBytes ?? 0])),
          cpu: Math.max(100, ...measured.map(({ runtime }) => runtime.resources.cpuPercent ?? 0)),
        }} /> : nothing}
        <p className="mt-2 text-xs text-muted-foreground">{t("resourceView.serverHint")}</p>
      </TabsContent>
      {tab !== "sessions" && <div className="mt-3 flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs text-muted-foreground" aria-live="polite">{count > 0 && t("testView.results", { from: first + 1, to: Math.min(count, first + PAGE_SIZE), count })}</p>
        {pages > 1 && <nav aria-label={t("resourceView.pages")} className="flex items-center gap-2">
          <Button size="sm" variant="outline" disabled={!currentPage} onClick={() => setPage(currentPage - 1)}>{t("project.previousPage")}</Button>
          <span className="text-xs tabular-nums">{currentPage + 1} / {pages}</span>
          <Button size="sm" variant="outline" disabled={currentPage + 1 >= pages} onClick={() => setPage(currentPage + 1)}>{t("project.nextPage")}</Button>
        </nav>}
      </div>}
    </Tabs>
    <Sheet open={!!selectedSnapshot} onOpenChange={(next) => { if (!next) setSelection(null); }}><SheetContent closeLabel={t("common.close")} className="overflow-y-auto outline-none data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
      // The first control is a copy button; its tooltip would open with the sheet and take the first Escape.
      onOpenAutoFocus={(event) => { event.preventDefault(); (event.currentTarget as HTMLElement).focus(); }}
      onCloseAutoFocus={(event) => { event.preventDefault(); restoreDetailFocus(sectionRef.current, focusReturn.current); focusReturn.current = null; }}>
      {selectedSnapshot ? <>
        <SheetHeader className="pr-12">
          <SheetTitle className="break-words">{selectedRow ? worktreeName(selectedRow.worktree) : selectedSnapshot.project.name}</SheetTitle>
          <SheetDescription className="break-words">{selectedRow ? selectedSnapshot.project.name : t(runtimeActive(selectedSnapshot) ? "resourceView.serverDetails" : "resourceView.serverStopped")}</SheetDescription>
        </SheetHeader>
        <div className="space-y-5 px-4 pb-6">
          <div className="grid gap-2">
            {selectedRow?.worktree.branch && <Value kind="branch" value={selectedRow.worktree.branch} />}
            {selectedPath && <Value kind="path" value={selectedPath} />}
          </div>
          {selectedRow ? <StorageDetails key={selectedRow.key} row={selectedRow} session={session} manageable={offered(access.project(selectedRow.snapshot.project.id, "storage:manage"))} blockedReason={blockText} refresh={(path) => refresh(selectedRow, path)} deleteCache={(path) => deleteCache(selectedRow, path)} /> : <ResourceMonitor resources={selectedSnapshot.runtime.resources} />}
        </div>
      </> : null}
    </SheetContent></Sheet>
  </section>;
}

/** The history and largest directories of one worktree, which only a read of that tree alone releases. */
function StorageDetails({ row, session, manageable, blockedReason, refresh, deleteCache }: {
  row: StorageRow; session: SystemSession | null; manageable: boolean; blockedReason: string | null;
  refresh: (path: string) => Promise<void>; deleteCache: (path: string) => Promise<void>;
}) {
  const { t } = useI18n();
  const registrationId = row.snapshot.project.id;
  const changes = useChangeRevision(["storage"], registrationId);
  // The own writes read again as well, for a time without the event stream; a failed one may have had an effect.
  const [writes, setWrites] = useState(0);
  const thenRead = (write: (path: string) => Promise<void>) => async (path: string) => {
    try { await write(path); } finally { setWrites(count => count + 1); }
  };
  const read = useSystemRead(session, "storage.read", { registrationId, worktreePaths: [row.worktree.path] }, { revision: `${changes}:${writes}` });
  const { value } = read;
  return <>
    {read.failure && (value
      ? <div className="grid gap-1"><ViewStale at={read.receivedAt} onRefresh={read.refresh} /><p className="text-xs text-muted-foreground">{read.failure}</p></div>
      : <ViewFailed title={t("resourceView.detailUnread")} detail={read.failure} onRetry={read.refresh} />)}
    {!value && !read.failure && <ViewLoading shape="figures" />}
    <WorktreeStoragePanel name={row.snapshot.project.name} worktreePath={row.worktree.path} readOnly={row.worktree.prunable} manageable={manageable} blockedReason={blockedReason}
      refresh={thenRead(refresh)} deleteCache={thenRead(deleteCache)}
      selected={value && { ...value.snapshots[0], history: value.detail?.history ?? [], topDirectories: value.detail?.topDirectories ?? [] }} />
  </>;
}
