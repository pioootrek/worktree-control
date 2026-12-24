"use client";

import { ArrowDown, ChevronDown, ChevronUp, CircleAlert, Download, Pause, Play, RefreshCw, Search, WrapText } from "lucide-react";
import { type KeyboardEvent, type Ref, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Input } from "@/components/ui/input";
import { ScrollArea } from "@/components/ui/scroll-area";
import { Value } from "@/components/value";
import { withoutServer, type ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { useChangeRevision } from "@/features/events/live-changes";
import { RuntimeBadge } from "@/features/runtime/runtime-badge";
import type { SystemSession } from "@/features/system/system-session";
import { useSystemRead } from "@/features/system/use-system-read";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { RegistrationPhase } from "@/shared/contracts/operations";
import { RUNTIME_LOGS_MAX_LIMIT } from "@/shared/contracts/system-operations";
import { cleanLogText, logLevel, logMatches } from "./log-text";

export interface RuntimeLogs {
  /** Null until they were read; a later failure keeps the lines read before it. */
  lines: string[] | null;
  /** Older or longer output is missing from `lines`. */
  truncated: boolean;
  failure: string | null;
  refresh?: () => void;
}

/**
 * A registration's retained lines (`runtime_logs.read`), read again when `revision` changes. `fallback` also reads them
 * at that slow interval on a visible page, for a view that does not say when the event stream is lost.
 */
export function useRuntimeLogs(session: SystemSession | null, registrationId: string, revision: unknown, { enabled = true, fallback }: { enabled?: boolean; fallback?: number } = {}): RuntimeLogs & { loading: boolean; refresh: () => void } {
  const { value, failure, loading, refresh } = useSystemRead(session, "runtime_logs.read", { registrationId, limit: RUNTIME_LOGS_MAX_LIMIT }, {
    enabled, revision, ...(fallback === undefined ? {} : { polls: () => true, every: fallback, limit: Infinity }),
  });
  return { lines: value?.lines ?? null, truncated: value?.truncated ?? false, failure, loading, refresh };
}

/** What the view's search field needs of a console to walk the hits of all of them. */
interface LogConsoleHandle {
  matches: number;
  /** Moves to the next or previous hit; false when this console has no further one. */
  step: (delta: 1 | -1) => boolean;
  /** Moves to the first hit, or to the last one when walking back. */
  enter: (delta: 1 | -1) => void;
}

export function LogsDashboard({ snapshots, aggregate, session }: { snapshots: ConfiguredSnapshot[]; aggregate: boolean; session: SystemSession | null }) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const consoles = useRef(new Map<string, LogConsoleHandle>());
  const walking = useRef<string | null>(null);

  const walk = (event: KeyboardEvent) => {
    if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
    event.preventDefault();
    const delta = event.shiftKey ? -1 : 1;
    const found = snapshots.map(({ project }) => project.id).filter(id => (consoles.current.get(id)?.matches ?? 0) > 0);
    if (!found.length) return;
    const at = Math.max(0, found.indexOf(walking.current ?? ""));
    walking.current = found[at];
    if (consoles.current.get(found[at])?.step(delta)) return;
    walking.current = found[(at + delta + found.length) % found.length];
    consoles.current.get(walking.current)?.enter(delta);
  };

  return <section data-logs-dashboard className="min-w-0 space-y-3" aria-label={t("project.logs")}>
    <div className="relative">
      <Search className="pointer-events-none absolute top-2 left-2.5 size-4 text-muted-foreground" aria-hidden />
      <Input type="search" data-view-search className="pl-8" aria-label={t(aggregate ? "logsView.searchAll" : "logsView.search")} placeholder={t("logsView.searchHint")}
        value={query} onChange={event => { walking.current = null; setQuery(event.target.value); }} onKeyDown={walk} />
    </div>
    {snapshots.map(snapshot => <SnapshotLogConsole key={JSON.stringify([snapshot.project.id, snapshot.runtime.startedAt, snapshot.runtime.worktreePath])}
      ref={handle => { if (handle) consoles.current.set(snapshot.project.id, handle); else consoles.current.delete(snapshot.project.id); }}
      snapshot={snapshot} session={session} aggregate={aggregate} query={query} clearQuery={() => setQuery("")} />)}
  </section>;
}

/** One registration of the installation dashboard: its lines are read again when the event stream names its runtime or output. */
function SnapshotLogConsole({ snapshot, session, ...view }: { snapshot: ConfiguredSnapshot; session: SystemSession | null; aggregate: boolean; query: string; clearQuery: () => void; ref: Ref<LogConsoleHandle> }) {
  const { project, runtime } = snapshot;
  const revision = useChangeRevision(["runtime", "logs"], project.id);
  // A server that never ran has no lines to ask for.
  const enabled = runtime.phase !== "stopped" || runtime.startedAt !== null || snapshot.discovery.result === "unavailable" || snapshot.worktrees.some((w) => w.insights?.lastLaunchedAt);
  const logs = useRuntimeLogs(session, project.id, `${revision}:${runtime.phase}`, { enabled });
  return <LogConsole {...view} name={project.name} registrationId={project.id} port={project.port} phase={runtime.phase} startedAt={runtime.startedAt}
    noServer={withoutServer(snapshot)} place={snapshot.worktrees.find((w) => w.path === runtime.worktreePath)?.branch ?? runtime.worktreePath} logs={enabled ? logs : NO_LOGS} />;
}

const NO_LINES: string[] = [];
const NO_LOGS: RuntimeLogs = { lines: NO_LINES, truncated: false, failure: null };

const LEVEL_CLASS = {
  error: "border-destructive bg-destructive/10",
  warning: "border-warning-foreground/60",
} as const;

/** The reader of one runtime's lines. Mount it per run (`startedAt` and worktree in its key): a new run starts a new view. */
export function LogConsole({ name, registrationId, port, phase, startedAt, noServer, place, logs, aggregate, query, clearQuery, heading: Heading = "h3", ref }: {
  name: string; registrationId: string; port: number | null; phase: RegistrationPhase; startedAt: string | null; noServer: boolean;
  /** The branch or path of the runtime's worktree, when known. */
  place: string | null;
  logs: RuntimeLogs; aggregate: boolean; query: string; clearQuery: () => void;
  /** `h5` inside a registration's own section, where the console is also shorter. */
  heading?: "h3" | "h5";
  ref?: Ref<LogConsoleHandle>;
}) {
  const { t, locale } = useI18n();
  const raw = logs.lines ?? NO_LINES;
  const [paused, setPaused] = useState<{ lines: string[]; reason: "reading" | "search" } | null>(() =>
    query && logMatches(raw.map(cleanLogText), query).matches.length ? { lines: [...raw], reason: "search" } : null);
  const [previousQuery, setPreviousQuery] = useState(query);
  const [expanded, setExpanded] = useState(() => query ? Boolean(logMatches(raw.map(cleanLogText), query).matches.length) : phase !== "stopped");
  const [hit, setHit] = useState(0);
  const [wrap, setWrap] = useState(true);
  /** The error line shown last, an index into the paused lines. */
  const [shownError, setShownError] = useState<number | null>(null);
  const root = useRef<HTMLElement>(null);
  const viewport = useRef<HTMLDivElement>(null);
  /** The scroll position this component set or saw last: only a user's own scrolling differs from it. */
  const placed = useRef(0);
  const lines = useMemo(() => (paused?.lines ?? raw).map(cleanLogText), [paused, raw]);
  const levels = useMemo(() => lines.map(logLevel), [lines]);
  const errors = useMemo(() => levels.flatMap((level, index) => level === "error" ? [index] : []), [levels]);
  const content = lines.join("\n");
  const { matches, truncated } = useMemo(() => logMatches(lines, query), [lines, query]);
  if (previousQuery !== query) {
    setPreviousQuery(query);
    setHit(0);
    setShownError(null);
    if (!query) {
      if (paused?.reason === "search") setPaused(null);
      if (phase !== "stopped") setExpanded(true);
    } else if (paused?.reason === "reading") {
      setExpanded(true);
    } else if (matches.length) {
      setExpanded(true);
      if (paused === null) setPaused({ lines: [...raw], reason: "search" });
    } else {
      setPaused(null);
      setExpanded(false);
    }
  } else if (query && paused === null && matches.length) {
    // A zero-hit search follows live output until its first match arrives.
    setPaused({ lines: [...raw], reason: "search" });
    setExpanded(true);
  }
  const currentHit = matches.length ? hit % matches.length : 0;
  const byLine = new Map<number, Array<{ start: number; end: number; index: number }>>();
  matches.forEach((match, index) => byLine.set(match.line, [...(byLine.get(match.line) ?? []), { ...match, index }]));
  const hasNew = paused !== null && (paused.lines.length !== raw.length || raw.some((line, index) => paused.lines[index] !== line));
  const active = ["running", "starting", "stopping"].includes(phase);
  const open = !aggregate || expanded;
  const following = paused === null;

  // Following keeps the newest line in view, also when the window or the wrapping changes the console's size.
  useLayoutEffect(() => {
    const element = viewport.current;
    if (!following || !open || !element) return;
    const toEnd = () => { element.scrollTop = element.scrollHeight; placed.current = element.scrollTop; };
    toEnd();
    const observer = new ResizeObserver(toEnd);
    observer.observe(element);
    return () => observer.disconnect();
  }, [content, following, wrap, open]);

  useEffect(() => {
    const element = viewport.current;
    const target = element?.querySelector<HTMLElement>(shownError === null ? '[data-current-hit="true"]' : "[data-current-error]");
    if (!element || !target) return;
    const box = element.getBoundingClientRect();
    const at = target.getBoundingClientRect();
    const line = parseFloat(getComputedStyle(target).lineHeight);
    element.scrollTop = Math.round((element.scrollTop + at.top - box.top - element.clientHeight / 2) / line) * line;
    placed.current = element.scrollTop;
    if (!wrap && shownError === null) element.scrollLeft += at.left - box.left - element.clientWidth / 2;
  }, [query, currentHit, matches.length, shownError, wrap, open]);

  const pause = () => setPaused({ lines: [...raw], reason: "reading" });
  const resume = () => { clearQuery(); setHit(0); setShownError(null); setPaused(null); };
  const showHit = (index: number) => { setShownError(null); setHit(index); };
  const move = (delta: number) => showHit((currentHit + delta + matches.length) % Math.max(matches.length, 1));
  /** The newest error first, then the ones before it. */
  const showError = () => {
    if (following) pause();
    setShownError(errors.findLast(index => shownError !== null && index < shownError) ?? errors.at(-1) ?? null);
  };
  const onScroll = () => {
    const element = viewport.current;
    if (!element) return;
    const moved = element.scrollTop - placed.current;
    placed.current = element.scrollTop;
    const atBottom = element.scrollHeight - element.clientHeight - element.scrollTop < 24;
    if (following && moved < 0 && !atBottom) pause();
    else if (!following && moved > 0 && atBottom && !query) { setShownError(null); setPaused(null); }
  };
  const download = () => {
    const url = URL.createObjectURL(new Blob([content], { type: "text/plain;charset=utf-8" }));
    const anchor = document.createElement("a");
    anchor.href = url; anchor.download = `${name.replace(/[^a-zA-Z0-9_-]+/g, "-") || "server"}-logs.txt`;
    document.body.append(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
  };

  useImperativeHandle(ref, () => {
    const show = (index: number) => { setExpanded(true); showHit(index); root.current?.scrollIntoView({ block: "nearest" }); };
    return {
      matches: matches.length,
      step(delta) {
        const next = currentHit + delta;
        if (next < 0 || next >= matches.length) return false;
        show(next);
        return true;
      },
      enter: delta => show(delta > 0 ? 0 : matches.length - 1),
    };
  });

  const empty = logs.lines === null ? logs.failure ? "logsView.unread" : "logsView.loading" : noServer ? "logsView.noServer" : startedAt === null && phase === "stopped" ? "logsView.neverRan" : "logsView.empty";

  const follow = <Button variant="ghost" size="sm" onClick={() => following ? pause() : resume()}>{following ? <Pause aria-hidden /> : <Play aria-hidden />}{t(following ? "logsView.pause" : "logsView.follow")}</Button>;

  return <Collapsible open={open} onOpenChange={setExpanded} asChild><section ref={root} aria-label={name} className="min-w-0 scroll-mt-20 rounded-lg border bg-card" data-log-console data-project-id={registrationId}>
    {/* Below the page's own sticky header, so the project of the lines on screen is always named. */}
    <div className={cn("sticky top-[4.25rem] z-10 flex min-h-11 flex-wrap items-center gap-x-2 gap-y-1 rounded-t-lg bg-card px-3 py-1.5 sm:top-14", open ? "border-b" : "rounded-b-lg")}>
      {aggregate ? <CollapsibleTrigger asChild><Button variant="ghost" size="icon-sm" className="-ml-1.5" aria-label={t(expanded ? "logsView.collapse" : "logsView.expand", { project: name })}>{expanded ? <ChevronUp aria-hidden /> : <ChevronDown aria-hidden />}</Button></CollapsibleTrigger> : null}
      <Heading tabIndex={-1} className="min-w-0 scroll-mt-20 rounded-sm text-sm font-semibold break-words focus-visible:outline-2 focus-visible:outline-primary">{name}</Heading>
      <RuntimeBadge phase={phase} noServer={noServer} />
      <span className="text-xs text-muted-foreground">{t(active ? "logsView.currentRun" : phase === "failed" ? "logsView.serverFailureLogs" : startedAt ? "logsView.lastRun" : "logsView.noRun")}</span>
      <div className="ml-auto flex flex-wrap items-center gap-1">
        {query ? <Badge variant={matches.length ? "default" : "outline"}>{t("logsView.matches", { count: matches.length })}{truncated ? "+" : ""}</Badge> : null}
        {open ? <>
          {query ? <>
            <span className="min-w-10 text-center font-mono text-xs text-muted-foreground tabular-nums" role="status">{`${matches.length ? currentHit + 1 : 0}/${matches.length}${truncated ? "+" : ""}`}</span>
            <Button variant="ghost" size="icon-sm" disabled={!matches.length} aria-label={t("logsView.previous")} title={`${t("logsView.previous")} (Shift+Enter)`} onClick={() => move(-1)}><ChevronUp aria-hidden /></Button>
            <Button variant="ghost" size="icon-sm" disabled={!matches.length} aria-label={t("logsView.next")} title={`${t("logsView.next")} (Enter)`} onClick={() => move(1)}><ChevronDown aria-hidden /></Button>
          </> : null}
          {errors.length ? <Button variant="ghost" size="sm" title={t("logsView.showError")} onClick={showError}><CircleAlert aria-hidden className="text-destructive" />{t("logsView.errors", { count: errors.length })}</Button> : null}
          {follow}
          <Button variant={wrap ? "secondary" : "ghost"} size="icon-sm" aria-pressed={wrap} aria-label={t("logsView.wrap")} title={t("logsView.wrap")} onClick={() => setWrap(!wrap)}><WrapText aria-hidden /></Button>
          {content ? <>
            <CopyButton value={content} label={t("logsView.copy")} className="size-7" />
            <Button variant="ghost" size="icon-sm" className="text-muted-foreground" aria-label={t("logsView.download")} title={t("logsView.download")} onClick={download}><Download aria-hidden /></Button>
          </> : null}
        </> : following ? null : <>
          {/* The count beside it is that of the held lines. */}
          <span className="text-xs text-muted-foreground">{t("logsView.paused")}</span>
          {follow}
        </>}
      </div>
    </div>
    <CollapsibleContent>
      {logs.failure ? <Alert variant={logs.lines === null ? "destructive" : "warning"} role="alert" className="rounded-none border-0 border-b" data-log-failure><AlertDescription className="flex flex-wrap items-center gap-2"><span className="min-w-0 grow">{logs.failure}{logs.lines === null ? "" : ` ${t("logsView.stale")}`}</span>
        {logs.refresh ? <Button variant="outline" size="xs" onClick={logs.refresh}><RefreshCw aria-hidden />{t("viewState.retry")}</Button> : null}</AlertDescription></Alert> : null}
      {/* The viewport is a whole number of 1.25rem lines high and has no padding of its own: at the end no line is cut. */}
      <div className="bg-muted/30 py-2">
        <ScrollArea className={cn("min-w-0", aggregate || Heading === "h5" ? "h-70" : "h-120 supports-[height:round(down,1px,1px)]:h-[max(20rem,round(down,100dvh_-_16rem,1.25rem))]")} horizontal={!wrap} viewportRef={viewport}
          viewportProps={{ tabIndex: 0, role: "region", "aria-label": t("logsView.console"), onScroll, onKeyDown: (event) => { if (query && event.key === "Enter") { event.preventDefault(); move(event.shiftKey ? -1 : 1); } } }}>
          <pre className={cn("min-w-0 font-mono text-xs leading-5 [overflow-anchor:none]", wrap ? "whitespace-pre-wrap break-all" : "w-max min-w-full whitespace-pre")} data-log-lines>{lines.length ? lines.map((line, index) => {
            const parts = []; let cursor = 0;
            for (const match of byLine.get(index) ?? []) {
              parts.push(line.slice(cursor, match.start));
              parts.push(<mark key={match.start} data-current-hit={match.index === currentHit} className={match.index === currentHit ? "bg-primary text-primary-foreground outline-1 outline-primary" : "bg-warning text-warning-foreground"}>{line.slice(match.start, match.end)}</mark>);
              cursor = match.end;
            }
            parts.push(line.slice(cursor));
            const level = levels[index];
            return <span key={index} data-log-line data-log-level={level ?? undefined} data-current-error={index === shownError ? "" : undefined}
              className={cn("block min-h-5 border-l-2 border-transparent pr-3 pl-2.5", level && LEVEL_CLASS[level], index === shownError && "bg-destructive/25")}>{parts}{index < lines.length - 1 ? "\n" : ""}</span>;
          }) : <span className="block px-3 whitespace-normal text-muted-foreground">{t(empty)}</span>}</pre>
        </ScrollArea>
      </div>
      <div className="flex min-h-11 flex-wrap items-center gap-x-4 gap-y-1 border-t px-3 py-1.5 text-xs text-muted-foreground">
        {place === null ? null : <Value kind={place.startsWith("/") ? "path" : "branch"} value={place} hideLabel className="max-w-full" />}
        {noServer || port === null ? null : <span className="font-mono">{t("project.port")} {port}</span>}
        {startedAt ? <p>{t("logsView.started", { time: new Date(startedAt).toLocaleString(locale) })}</p> : null}
        <p>{t("logsView.retained", { count: lines.length })}{following ? "" : ` · ${t("logsView.paused")}`}{truncated ? ` · ${t("logsView.matchLimit")}` : ""}{logs.truncated ? ` · ${t("logsView.truncated")}` : ""}</p>
        {following ? null : <Button size="sm" className="ml-auto" variant={hasNew ? "default" : "outline"} onClick={resume}><ArrowDown aria-hidden />{t(hasNew ? "logsView.newEntries" : "logsView.bottom")}</Button>}
      </div>
    </CollapsibleContent>
  </section></Collapsible>;
}
