"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { TestRunSession } from "@/features/verification/test-run-session";
import { fetchTestComparison, fetchTestHistory, fetchTestMetrics, isAbort, latestRequestSlot, telemetryFailure, type TelemetryRequestError } from "./telemetry-client";
import type { TelemetryComparison, TelemetryEntry, TelemetryMetrics, TelemetryPage } from "./telemetry-types";
import {
  chronologicalPair, currentCursor, DEFAULT_FILTERS, firstPage, historyFilter, nextPage, previousPage, toggleSelection,
  type PageTrail, type TelemetryFilters,
} from "./telemetry-model";

interface Loaded<T> { key: string; scope: string; data: T | null; error: TelemetryRequestError | null }
const failure = telemetryFailure;

/**
 * Explicit, bounded reads for one registration (D3-7: `test_run.metrics`, `test_run.history_list` and
 * `test_run.compare` under the session's credential and coordination). Filters and the anchored window change only
 * through user actions; there is no timer and no automatic fetch-all. A new session reads everything again.
 *
 * `generation` counts the scopes whose access may differ from the previous one: it advances when the session changes
 * and when a read is refused access. Either clears the selection and the comparison (its request is cancelled), and
 * the view closes a detail it opened under an earlier generation. A refusal of any read, a page or a comparison
 * included, also drops the summary and the runs already read: both show the refusal until the user reads again.
 */
export function useTelemetry({ registrationId, session, onRefused }: {
  registrationId: string;
  session: TestRunSession;
  /** Access to the registration's runs was refused here: an owner showing runs of its own reads them again. */
  onRefused?: () => void;
}) {
  const access = session;
  const projectId = registrationId;
  const [filters, setFiltersState] = useState<TelemetryFilters>(DEFAULT_FILTERS);
  const [anchor, setAnchor] = useState(() => Date.now());
  const [trail, setTrail] = useState<PageTrail>(firstPage);
  const [metrics, setMetrics] = useState<Loaded<TelemetryMetrics> | null>(null);
  const [history, setHistory] = useState<Loaded<TelemetryPage> | null>(null);
  /** The newest runs of the scope, whichever page is shown: what the trend is read from. */
  const [newest, setNewest] = useState<{ scope: string; items: readonly TelemetryEntry[] } | null>(null);
  const [selected, setSelected] = useState<TelemetryEntry[]>([]);
  const [comparison, setComparison] = useState<{ pair: [string, string]; data: TelemetryComparison | null; error: TelemetryRequestError | null } | null>(null);
  const [metricsSlot] = useState(latestRequestSlot);
  const [historySlot] = useState(latestRequestSlot);
  const [comparisonSlot] = useState(latestRequestSlot);

  const filter = useMemo(() => historyFilter(projectId, filters, anchor), [projectId, filters, anchor]);
  const cursor = currentCursor(trail);
  // The session belongs to the scope: what one session read is never shown for another.
  const [sessionScope, setSessionScope] = useState<{ owner: unknown; id: number }>({ owner: session.owner, id: 0 });
  const [generation, setGeneration] = useState(0);
  if (sessionScope.owner !== session.owner) {
    setSessionScope({ owner: session.owner, id: sessionScope.id + 1 });
    setGeneration(generation + 1);
    setSelected([]);
    setComparison(null);
    setTrail(firstPage());
  }
  // The comparison of a replaced session is never delivered.
  useEffect(() => () => comparisonSlot.cancel(), [comparisonSlot, sessionScope.id]);
  const scopeKey = JSON.stringify([projectId, filters, sessionScope.id]);
  const metricsKey = JSON.stringify([scopeKey, anchor]);
  const historyKey = JSON.stringify([metricsKey, cursor]);

  /** The refusal of this session, filter and anchor; another key reads again. */
  const [denial, setDenial] = useState<{ key: string; error: TelemetryRequestError } | null>(null);
  const denied = denial?.key === metricsKey ? denial.error : null;
  const latest = useRef({ metricsKey, onRefused });
  useEffect(() => { latest.current = { metricsKey, onRefused }; });
  /** A read refused access: nothing read or chosen under the earlier access stays, and nothing of it is still read. */
  const refused = useCallback((error: TelemetryRequestError) => {
    metricsSlot.cancel();
    historySlot.cancel();
    comparisonSlot.cancel();
    setDenial({ key: latest.current.metricsKey, error });
    setMetrics(null);
    setHistory(null);
    setNewest(null);
    setGeneration((current) => current + 1);
    setSelected([]);
    setComparison(null);
    latest.current.onRefused?.();
  }, [comparisonSlot, historySlot, metricsSlot, setComparison, setDenial, setGeneration, setHistory, setMetrics, setNewest, setSelected]);

  useEffect(() => {
    const request = metricsSlot.begin();
    fetchTestMetrics(access, filter, request.signal).then(
      (data) => { if (request.current()) setMetrics({ key: metricsKey, scope: scopeKey, data, error: null }); },
      (cause) => {
        if (isAbort(cause) || !request.current()) return;
        const error = failure(cause);
        if (error.kind === "forbidden") refused(error);
        else setMetrics({ key: metricsKey, scope: scopeKey, data: null, error });
      },
    );
    return () => metricsSlot.cancel();
  }, [access, filter, metricsKey, metricsSlot, refused, scopeKey]);

  useEffect(() => {
    const request = historySlot.begin();
    fetchTestHistory(access, filter, cursor, request.signal).then(
      (data) => {
        if (!request.current()) return;
        setHistory({ key: historyKey, scope: scopeKey, data, error: null });
        if (cursor === null) setNewest({ scope: scopeKey, items: data.items });
      },
      (cause) => {
        if (isAbort(cause) || !request.current()) return;
        const error = failure(cause);
        if (error.kind === "forbidden") refused(error);
        else setHistory({ key: historyKey, scope: scopeKey, data: null, error });
      },
    );
    return () => historySlot.cancel();
  }, [access, filter, cursor, historyKey, historySlot, refused, scopeKey]);

  const closeComparison = useCallback(() => { comparisonSlot.cancel(); setComparison(null); }, [comparisonSlot]);

  /** A filter change starts a new result set: page, selection and comparison are cleared. */
  const setFilters = useCallback((next: Partial<TelemetryFilters>) => {
    setFiltersState((current) => ({ ...current, ...next }));
    setAnchor(Date.now());
    setTrail(firstPage());
    setSelected([]);
    closeComparison();
  }, [closeComparison]);

  const clearFilters = useCallback(() => setFilters({ presetId: null, worktreePath: null, processOutcome: null, attribution: null }), [setFilters]);

  /** Re-anchors the window at now. Cursors are window-bound, so listing restarts at its first page. */
  const refresh = useCallback(() => { setAnchor(Date.now()); setTrail(firstPage()); }, []);

  const historyPage = history?.key === historyKey ? history : null;
  const goNext = useCallback(() => {
    const next = historyPage?.data?.nextCursor ?? null;
    if (next) setTrail((current) => nextPage(current, next));
  }, [historyPage]);
  const goPrevious = useCallback(() => setTrail(previousPage), []);

  const toggle = useCallback((entry: TelemetryEntry) => {
    setSelected((current) => {
      const ids = toggleSelection(current.map((item) => item.summary.runId), entry.summary.runId);
      const known = new Map([...current, entry].map((item) => [item.summary.runId, item]));
      return ids.map((id) => known.get(id)!).filter(Boolean);
    });
  }, []);
  const clearSelection = useCallback(() => setSelected([]), []);

  const compare = useCallback(async () => {
    const pair = chronologicalPair(selected.map((entry) => ({ runId: entry.summary.runId, queuedAt: entry.summary.queuedAt })));
    if (!pair) return;
    const request = comparisonSlot.begin();
    setComparison({ pair, data: null, error: null });
    try {
      const data = await fetchTestComparison(access, pair[0], pair[1], request.signal);
      if (request.current()) setComparison({ pair, data, error: null });
    } catch (cause) {
      if (isAbort(cause) || !request.current()) return;
      const error = failure(cause);
      if (error.kind === "forbidden") refused(error);
      else setComparison({ pair, data: null, error });
    }
  }, [access, comparisonSlot, refused, selected]);

  const currentMetrics = metrics?.key === metricsKey ? metrics : null;
  // A refresh of the same scope keeps the previous summary visible while it revalidates.
  const shownMetrics = currentMetrics ?? (metrics?.data && metrics.scope === scopeKey ? metrics : null);

  return {
    filters, setFilters, clearFilters, refresh, anchor, filter, generation,
    metrics: denied ? { data: null, error: denied, loading: false, stale: false }
      : { data: shownMetrics?.data ?? null, error: currentMetrics?.error ?? null, loading: !currentMetrics, stale: !currentMetrics && !!shownMetrics },
    history: { data: denied ? null : historyPage?.data ?? null, error: denied ?? historyPage?.error ?? null, loading: !denied && !historyPage, pageIndex: trail.index, key: historyKey },
    newest: newest?.scope === scopeKey ? newest.items : [],
    goNext, goPrevious,
    selected, toggle, clearSelection,
    comparison, compare, closeComparison,
  };
}
export type TelemetryState = ReturnType<typeof useTelemetry>;
