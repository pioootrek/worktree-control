"use client";

import { ChevronRight, RefreshCw } from "lucide-react";
import { Fragment, useEffect, useId, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ViewEmpty, ViewLoading } from "@/components/view-state";
import { bytes } from "@/features/storage/resource-summary";
import { Disclosure, Figures } from "@/features/system/disclosure";
import type { Translate } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { closeReasonText, formatDuration, qualifyingIdleMs, remainingLifetimeMs, sortSessions, type McpDiagnosticsRead, type McpSessionView, type McpSnapshotView, type SessionSort } from "./session-summary";

function stateLabel(session: McpSessionView, t: Translate) {
  const state = !session.initialized && !session.closed ? t("mcpSessions.initializing") : session.state === "open" ? t("mcpSessions.state.open") : session.state === "draining" ? t("mcpSessions.state.draining") : t("mcpSessions.state.closed");
  const transport = session.transportPhase === "open" ? t("mcpSessions.transport.open") : session.transportPhase === "interrupted" ? t("mcpSessions.transport.interrupted") : session.transportPhase === "request-only" ? t("mcpSessions.transport.request-only") : t("mcpSessions.transport.closed");
  return `${state} · ${transport}`;
}
function renewalLabel(value: string, t: Translate) {
  return value === "renewing" ? t("mcpSessions.renewing") : value === "stopped-idle" ? t("mcpSessions.stopped-idle") : t("mcpSessions.none");
}

const Hint = ({ children }: { children: string }) => <p className="max-w-prose text-xs text-pretty text-muted-foreground">{children}</p>;

/**
 * The shared `/mcp` + `/mcp/operations` budget. Absent (older controller) and
 * null (unreadable) are both unknown, never zero. Places below a limit are
 * shown as occupancy only; admission can still refuse.
 */
function SharedCapacity({ coordination: c, now }: { coordination: McpSnapshotView["coordination"]; now: number }) {
  const { t, locale } = useI18n();
  const title = t("mcpSessions.shared.title");
  if (!c) return (
    <Disclosure title={title} value={t("mcpSessions.unknown")} data-mcp-coordination={c === null ? "unavailable" : "absent"}>
      <Hint>{t(c === null ? "mcpSessions.shared.unavailable" : "mcpSessions.shared.notReported")}</Hint>
    </Disclosure>
  );
  const count = (value: number) => value.toLocaleString(locale);
  const ratio = (value: number, limit: number) => `${count(value)} / ${count(limit)}`;
  const refill = (ms: number) => (ms / 1000).toLocaleString(locale, { maximumFractionDigits: 1 });
  const oldest = c.oldestUnusedSeconds !== null ? t("mcpSessions.shared.oldest", { age: count(c.oldestUnusedSeconds), deadline: count(c.firstUseSeconds) })
    : c.unused === 0 ? t("mcpSessions.shared.oldestNone") : t("mcpSessions.shared.oldestUnknown");
  return (
    <Disclosure title={title} value={ratio(c.slots, c.limit)} data-mcp-coordination="reported">
      <Hint>{t("mcpSessions.shared.scope", { at: new Date(c.observedAt).toLocaleString(locale), seconds: Math.floor(Math.max(0, now - Date.parse(c.observedAt)) / 1000) })}</Hint>
      <Figures items={[
        { label: t("mcpSessions.shared.owner"), value: ratio(c.largestOwnerSlots, c.ownerLimit) },
        { label: t("mcpSessions.shared.unused"), value: count(c.unused), note: oldest },
      ]} />
      <Hint>{t("mcpSessions.shared.caveat")}</Hint>
      <div className="grid gap-2">
        <h4 className="text-sm font-medium">{t("mcpSessions.shared.breakdown")}</h4>
        <Figures items={[
          { label: t("mcpSessions.shared.legacy"), value: count(c.legacy) },
          { label: t("mcpSessions.shared.pending"), value: count(c.pending) },
          { label: t("mcpSessions.shared.live"), value: count(c.live) },
          { label: t("mcpSessions.shared.draining"), value: count(c.draining) },
        ]} />
        <Hint>{t("mcpSessions.shared.breakdownHint")}</Hint>
      </div>
      <div className="grid gap-2">
        <h4 className="text-sm font-medium">{t("mcpSessions.shared.decisions")}</h4>
        <Figures items={[
          { label: t("mcpSessions.shared.admitted"), value: count(c.attempts.admitted) },
          { label: t("mcpSessions.shared.rateRefused"), value: count(c.attempts.rateRefused) },
          { label: t("mcpSessions.shared.ownerRefused"), value: count(c.attempts.ownerRefused) },
          { label: t("mcpSessions.shared.globalRefused"), value: count(c.attempts.globalRefused) },
        ]} />
        <Hint>{t("mcpSessions.shared.decisionsHint")}</Hint>
      </div>
      <div className="grid gap-2">
        <h4 className="text-sm font-medium">{t("mcpSessions.shared.limiter")}</h4>
        <Figures items={[
          { label: t("mcpSessions.shared.ownerBurst"), value: t("mcpSessions.shared.burst", { count: count(c.limiter.ownerBurst), seconds: refill(c.limiter.ownerRefillMs) }) },
          { label: t("mcpSessions.shared.globalBurst"), value: t("mcpSessions.shared.burst", { count: count(c.limiter.globalBurst), seconds: refill(c.limiter.globalRefillMs) }) },
          { label: t("mcpSessions.shared.trackedOwners"), value: ratio(c.limiter.trackedOwners, c.limiter.maxOwners) },
        ]} />
        <Hint>{t("mcpSessions.shared.limiterHint")}</Hint>
      </div>
    </Disclosure>
  );
}

/** The retained sessions of the legacy endpoint, claim holders first; a row opens the rest of what is known of it. */
function SessionTable({ snapshot, now }: { snapshot: McpSnapshotView; now: number }) {
  const { t, locale } = useI18n();
  const id = useId();
  const [query, setQuery] = useState("");
  const [sort, setSort] = useState<SessionSort>({ field: "claims", descending: true });
  const [opened, setOpened] = useState<readonly number[]>([]);
  const words = query.trim().toLowerCase();
  const rows = sortSessions(snapshot.sessions, sort, now)
    .filter(session => `#${session.label} ${stateLabel(session, t)} ${renewalLabel(session.renewalPolicyState, t)}`.toLowerCase().includes(words));

  const date = (at: string) => new Date(at).toLocaleString(locale);
  const changeSort = (field: SessionSort["field"]) => setSort(current => ({ field, descending: current.field === field ? !current.descending : true }));
  const sortHead = (field: SessionSort["field"], className: string) => (
    <TableHead scope="col" className={className} aria-sort={sort.field === field ? sort.descending ? "descending" : "ascending" : "none"}>
      <Button variant="ghost" size="sm" className="-ml-2 px-2" aria-label={t(field === "claims" ? "mcpSessions.sortClaims" : "mcpSessions.sortIdle")} onClick={() => changeSort(field)}>
        {t(field === "claims" ? "mcpSessions.claims" : "mcpSessions.idle")}<span aria-hidden>{sort.field === field ? sort.descending ? "↓" : "↑" : ""}</span>
      </Button>
    </TableHead>
  );
  const idle = (session: McpSessionView) => { const age = qualifyingIdleMs(session, now); return age === null ? t("mcpSessions.never") : formatDuration(age); };
  const details = (session: McpSessionView) => [
    { label: t("mcpSessions.closeDue"), value: session.closeDueAt ? formatDuration(Date.parse(session.closeDueAt) - now) : t("mcpSessions.none"), note: session.closeDueAt && session.closeDueReason ? closeReasonText(session.closeDueReason, t) : undefined },
    { label: t("mcpSessions.lifetime"), value: formatDuration(remainingLifetimeMs(session, snapshot.policy.absoluteLifetimeSeconds, now)) },
    { label: t("mcpSessions.created"), value: date(session.createdAt) },
    { label: t("mcpSessions.activity"), value: session.lastQualifyingActivityAt ? date(session.lastQualifyingActivityAt) : t("mcpSessions.never") },
    { label: t("mcpSessions.renewal"), value: `${renewalLabel(session.renewalPolicyState, t)} · ${session.renewalTimers}`, note: t("mcpSessions.skipped", { count: session.renewalsSkippedByPolicy }) },
    { label: t("mcpSessions.responses"), value: `${session.openResponses} / ${session.sseResponses}` },
    { label: t("mcpSessions.operations"), value: session.operations },
    { label: t("mcpSessions.waiters"), value: session.statusWaits?.waiters ?? t("mcpSessions.unknown") },
  ];

  if (!snapshot.sessions.length) return <ViewEmpty title={t("mcpSessions.empty")} />;
  return (
    <div className="grid min-w-0 gap-2">
      <Input type="search" data-view-search aria-label={t("mcpSessions.search")} placeholder={t("mcpSessions.searchHint")} className="max-w-sm" value={query} onChange={event => setQuery(event.target.value)} />
      {rows.length ? (
        <div className="overflow-hidden rounded-lg border">
          <Table className="table-fixed">
            <caption className="sr-only">{t("mcpSessions.title")}</caption>
            <TableHeader>
              <TableRow>
                <TableHead scope="col">{t("mcpSessions.label")}</TableHead>
                {sortHead("claims", "w-20 sm:w-28")}
                {sortHead("idle", "w-28 sm:w-44")}
              </TableRow>
            </TableHeader>
            <TableBody>
              {rows.map(session => {
                const open = opened.includes(session.label);
                const detailId = `${id}-${session.label}`;
                return (
                  <Fragment key={session.label}>
                    <TableRow data-session-label={session.label} className="relative">
                      <TableCell className="whitespace-normal">
                        <button type="button" aria-expanded={open} aria-controls={open ? detailId : undefined} aria-label={t("mcpSessions.detailsFor", { label: session.label })}
                          className="group flex items-center gap-1 rounded-sm font-mono text-xs font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset"
                          onClick={() => setOpened(open ? opened.filter(label => label !== session.label) : [...opened, session.label])}>
                          <ChevronRight aria-hidden className="size-3.5 text-muted-foreground transition-transform duration-150 group-aria-expanded:rotate-90 motion-reduce:transition-none" />#{session.label}
                        </button>
                        <p className="pl-4.5 text-xs text-muted-foreground">{stateLabel(session, t)}</p>
                      </TableCell>
                      <TableCell className="font-mono text-xs tabular-nums">{session.claims}</TableCell>
                      <TableCell className="text-xs whitespace-normal tabular-nums">{idle(session)}</TableCell>
                    </TableRow>
                    {open && <TableRow id={detailId} className="hover:bg-transparent"><TableCell colSpan={3} className="p-4 whitespace-normal"><Figures items={details(session)} /></TableCell></TableRow>}
                  </Fragment>
                );
              })}
            </TableBody>
          </Table>
        </div>
      ) : <ViewEmpty title={t("mcpSessions.noMatch")} action={<Button size="sm" variant="outline" onClick={() => setQuery("")}>{t("mcpSessions.clearSearch")}</Button>} />}
      <Hint>{t("mcpSessions.coverage", { shown: rows.length, omitted: snapshot.omittedSessions })}</Hint>
      {snapshot.truncated > 0 && <p role="status" className="text-xs font-medium">{t("mcpSessions.incomplete")}</p>}
    </div>
  );
}

export function McpSessionsPanel({ read, refresh }: { read: McpDiagnosticsRead; refresh: () => void }) {
  const { t, locale } = useI18n();
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  const elapsed = read.receivedAt ? Math.max(0, tick - read.receivedAt) : 0;
  const snapshot = read.body?.mcp;
  const now = snapshot ? Date.parse(snapshot.observedAt) + elapsed : tick;
  const date = (at: string) => new Date(at).toLocaleString(locale);
  const stale = !!snapshot && (elapsed >= 15_000 || !!read.error);
  const cpu = snapshot?.controllerProcess.cpuPercent ?? null;

  return (
    <section data-mcp-sessions className="grid min-w-0 gap-4" aria-label={t("mcpSessions.title")}>
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0">
          <h2 className="font-semibold">{t("mcpSessions.title")}</h2>
          {snapshot && <p className="text-xs text-muted-foreground tabular-nums">{t("mcpSessions.observed", { at: date(snapshot.observedAt), seconds: Math.floor(elapsed / 1000) })}</p>}
        </div>
        <Button variant="outline" size="sm" disabled={read.loading} onClick={refresh}><RefreshCw aria-hidden />{t("mcpSessions.refresh")}</Button>
      </div>
      {read.error && <Alert variant="destructive"><AlertDescription>{t(`mcpSessions.${read.error}`)}</AlertDescription></Alert>}
      {stale && <p role="status" className="text-sm font-medium">{t("mcpSessions.stale")}</p>}
      {!read.body && !read.error && <ViewLoading shape="table" label={t("mcpSessions.loading")} />}
      {read.body?.status === "disabled" && <ViewEmpty title={t("mcpSessions.disabled")} />}
      {snapshot && <>
        <SessionTable snapshot={snapshot} now={now} />
        <div className="border-b">
          <SharedCapacity coordination={snapshot.coordination} now={now} />
          <Disclosure title={t("mcpSessions.legacy.title")} value={`${snapshot.admission.admittedSessions} / ${snapshot.admission.limit}`} data-mcp-legacy>
            <Hint>{t("mcpSessions.legacy.scope")}</Hint>
            <Figures items={([
              ["logical", snapshot.logicalSessions], ["initializing", snapshot.initializingSessions], ["draining", snapshot.drainingSessions],
              ["connections", snapshot.connections], ["claims", snapshot.claims], ["renewalTimers", snapshot.renewalTimers],
              ["refusals", snapshot.closeReasons["admission-refused"] ?? 0],
            ] as const).map(([key, value]) => ({ label: t(`mcpSessions.${key}`), value }))} />
            <Hint>{t("mcpSessions.claimScope")}</Hint>
          </Disclosure>
          <Disclosure title={t("mcpSessions.controller")} value={`RSS ${bytes(snapshot.controllerProcess.rssBytes)} · CPU ${cpu === null ? t("mcpSessions.unknown") : `${cpu.toLocaleString(locale, { maximumFractionDigits: 1 })}%`}`}>
            <Hint>{t("mcpSessions.sample", { at: date(snapshot.controllerProcess.sampledAt), seconds: Math.floor((snapshot.processSampleAgeMs + elapsed) / 1000), interval: snapshot.processSampleIntervalMs / 1000 })}</Hint>
            <Hint>{t("mcpSessions.processScope")}</Hint>
          </Disclosure>
          <Disclosure title={t("mcpSessions.policy")}>
            <Figures items={[
              { label: t("mcpSessions.perCredential"), value: snapshot.admission.perCredentialLimit },
              ...Object.entries(snapshot.policy).map(([key, value]) => ({ label: t(`mcpSessions.${key as keyof typeof snapshot.policy}`), value: formatDuration(value * 1000) })),
            ]} />
          </Disclosure>
          <Disclosure title={t("mcpSessions.history")} value={snapshot.recentClosures.length}>
            {snapshot.recentClosures.length ? (
              <ul className="grid gap-1.5 text-xs">
                {[...snapshot.recentClosures].reverse().map((closure, index) => (
                  <li key={`${closure.at}-${index}`} className="flex flex-wrap gap-x-3">
                    <time dateTime={closure.at} className="font-mono tabular-nums">{date(closure.at)}</time>
                    <span>{closeReasonText(closure.reason, t)}</span>
                    <span className="text-muted-foreground">{t("mcpSessions.operations")}: {closure.operationsAtClose}</span>
                  </li>
                ))}
              </ul>
            ) : <p className="text-sm text-muted-foreground">{t("mcpSessions.historyEmpty")}</p>}
            <Hint>{t("mcpSessions.historyHint")}</Hint>
            <div className="grid gap-2">
              <h4 className="text-sm font-medium">{t("mcpSessions.totals")}</h4>
              <Figures items={Object.entries(snapshot.closeReasons).map(([reason, value]) => ({ label: closeReasonText(reason, t), value }))} />
            </div>
          </Disclosure>
        </div>
        <Hint>{t("mcpSessions.scope")}</Hint>
      </>}
    </section>
  );
}
