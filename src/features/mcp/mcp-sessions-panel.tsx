"use client";

import { RefreshCw, TriangleAlert } from "lucide-react";
import { useEffect, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Value } from "@/components/value";
import { ViewEmpty, ViewLoading } from "@/components/view-state";
import { bytes } from "@/features/storage/resource-summary";
import { Disclosure, Figures } from "@/features/system/disclosure";
import { useI18n } from "@/i18n/provider";
import type { McpDiagnosticsRead, McpSnapshotView } from "./session-summary";

const Hint = ({ children }: { children: string }) => <p className="max-w-prose text-xs text-pretty text-muted-foreground">{children}</p>;

/** The places agents share. A budget that could not be read is unknown, never zero. */
function Places({ coordination: c, now }: { coordination: McpSnapshotView["coordination"]; now: number }) {
  const { t, locale } = useI18n();
  const title = t("mcpSessions.places.title");
  if (!c) return (
    <Disclosure title={title} value={t("mcpSessions.unknown")} data-mcp-places="unavailable">
      <Hint>{t("mcpSessions.places.unavailable")}</Hint>
    </Disclosure>
  );
  const count = (value: number) => value.toLocaleString(locale);
  const ratio = (value: number, limit: number) => `${count(value)} / ${count(limit)}`;
  const burst = (size: number, refillMs: number) => t("mcpSessions.places.burst", { count: count(size), seconds: (refillMs / 1000).toLocaleString(locale, { maximumFractionDigits: 1 }) });
  const oldest = c.oldestUnusedSeconds !== null ? t("mcpSessions.places.oldest", { age: count(c.oldestUnusedSeconds), deadline: count(c.firstUseSeconds) })
    : c.unused === 0 ? undefined : t("mcpSessions.places.oldestUnknown");
  return (
    <Disclosure title={title} value={ratio(c.slots, c.limit)} data-mcp-places="reported">
      <Hint>{t("mcpSessions.places.hint", { at: new Date(c.observedAt).toLocaleString(locale), seconds: Math.floor(Math.max(0, now - Date.parse(c.observedAt)) / 1000) })}</Hint>
      <Figures items={[
        { label: t("mcpSessions.places.live"), value: count(c.live) },
        { label: t("mcpSessions.places.unused"), value: count(c.unused), note: oldest },
        { label: t("mcpSessions.places.pending"), value: count(c.pending) },
        { label: t("mcpSessions.places.draining"), value: count(c.draining) },
        { label: t("mcpSessions.places.owner"), value: ratio(c.largestOwnerSlots, c.ownerLimit) },
      ]} />
      <div className="grid gap-2">
        <h4 className="text-sm font-medium">{t("mcpSessions.places.decisions")}</h4>
        <Figures items={[
          { label: t("mcpSessions.places.admitted"), value: count(c.attempts.admitted) },
          { label: t("mcpSessions.places.globalRefused"), value: count(c.attempts.globalRefused) },
          { label: t("mcpSessions.places.ownerRefused"), value: count(c.attempts.ownerRefused) },
          { label: t("mcpSessions.places.rateRefused"), value: count(c.attempts.rateRefused) },
        ]} />
      </div>
      <div className="grid gap-2">
        <h4 className="text-sm font-medium">{t("mcpSessions.places.rate")}</h4>
        <Figures items={[
          { label: t("mcpSessions.places.ownerBurst"), value: burst(c.limiter.ownerBurst, c.limiter.ownerRefillMs) },
          { label: t("mcpSessions.places.globalBurst"), value: burst(c.limiter.globalBurst, c.limiter.globalRefillMs) },
        ]} />
      </div>
    </Disclosure>
  );
}

/** Where agents connect and how many places they take. The view's verdict says whether they can. */
export function McpSessionsPanel({ read, refresh }: { read: McpDiagnosticsRead; refresh: () => void }) {
  const { t, locale } = useI18n();
  const [tick, setTick] = useState(() => Date.now());
  useEffect(() => {
    const interval = window.setInterval(() => setTick(Date.now()), 1000);
    return () => window.clearInterval(interval);
  }, []);
  const elapsed = read.receivedAt ? Math.max(0, tick - read.receivedAt) : 0;
  const snapshot = read.body?.mcp;
  const endpoint = read.body?.server.endpoint;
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
      {!read.body && !read.error && <ViewLoading shape="text" label={t("mcpSessions.loading")} />}
      {read.body?.status === "disabled" && <ViewEmpty title={t("mcpSessions.disabled")} />}
      {snapshot && <>
        {endpoint && (
          <div className="grid min-w-0 gap-1">
            <Value kind="url" value={endpoint} label={t("mcp.endpoint")} />
            <Hint>{t("mcpSessions.addressHint")}</Hint>
          </div>
        )}
        {snapshot.removedAddressRequests > 0 && (
          <Alert variant="warning" role="note" data-mcp-removed-address>
            <TriangleAlert aria-hidden />
            <AlertDescription>{t("mcpSessions.removedAddress", { count: snapshot.removedAddressRequests.toLocaleString(locale) })}</AlertDescription>
          </Alert>
        )}
        <div className="border-b">
          <Places coordination={snapshot.coordination} now={now} />
          <Disclosure title={t("mcpSessions.controller")} value={`RSS ${bytes(snapshot.controllerProcess.rssBytes)} · CPU ${cpu === null ? t("mcpSessions.unknown") : `${cpu.toLocaleString(locale, { maximumFractionDigits: 1 })}%`}`}>
            <Hint>{t("mcpSessions.sample", { at: date(snapshot.controllerProcess.sampledAt), seconds: Math.floor((snapshot.processSampleAgeMs + elapsed) / 1000), interval: snapshot.processSampleIntervalMs / 1000 })}</Hint>
            <Figures items={[{ label: t("mcpSessions.connections"), value: snapshot.connections }]} />
            <Hint>{t("mcpSessions.processScope")}</Hint>
          </Disclosure>
        </div>
      </>}
    </section>
  );
}
