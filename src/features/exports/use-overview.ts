"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { inMotion, nextReadIn, POLL_MAX_MS, type ExportsOverview } from "./exports-model";
import { ExportsFailure, type ExportsSession } from "./use-exports-session";

interface State { value: ExportsOverview | null; receivedAt: number; failure: ExportsFailure | null }

export interface OverviewRead extends State {
  loading: boolean;
  /** Reads again, and once more for what changed while a read was on its way. */
  refresh: () => void;
}

/** A regained focus and a tab shown again come together, and may follow a read the user just asked for. */
const FOCUS_REST_MS = 2_000;

/**
 * The schedules, their policy and their last results. No event tells of a schedule, so they are read when the view
 * opens, on `refresh`, when the window comes back, right after the next export is due and at a slowing pace while one
 * runs; never while the page is hidden. A failure keeps what was read, as stale, unless access itself was refused.
 */
export function useOverview(session: ExportsSession): OverviewRead {
  const [state, setState] = useState<State>({ value: null, receivedAt: 0, failure: null });
  const [loading, setLoading] = useState(true);
  const reader = useRef<(() => void) | null>(null);
  /** Reads in a row that no one asked for, while something is going on. */
  const attempt = useRef(0);

  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    let again = false;
    let startedAt = 0;
    const read = async () => {
      again = busy;
      if (busy) return;
      busy = true;
      setLoading(true);
      do {
        again = false;
        startedAt = Date.now();
        try {
          const value = await session.read("user_backup.overview", {}, controller.signal);
          if (controller.signal.aborted) return;
          setState({ value, receivedAt: Date.now(), failure: null });
        } catch (cause) {
          if (controller.signal.aborted) return;
          if (!(cause instanceof ExportsFailure)) throw cause;
          setState(current => ({ value: cause.read === "access" ? null : current.value, receivedAt: current.receivedAt, failure: cause }));
        }
      } while (again);
      busy = false;
      setLoading(false);
    };
    const returned = () => { if (!document.hidden && Date.now() - startedAt > FOCUS_REST_MS) void read(); };
    reader.current = () => void read();
    void read();
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    return () => {
      controller.abort();
      reader.current = null;
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
    };
  }, [session]);

  useEffect(() => {
    const { value, failure } = state;
    if (value === null) return;
    const now = Date.now();
    const passing = failure?.read === "busy" || failure?.read === "unavailable";
    const wait = failure === null ? nextReadIn(value, now, attempt.current) : passing ? POLL_MAX_MS : null;
    if (wait === null) return;
    const timer = window.setTimeout(() => {
      attempt.current = inMotion(value, now) ? attempt.current + 1 : 0;
      if (!document.hidden) reader.current?.();
    }, wait);
    return () => window.clearTimeout(timer);
  }, [state]);

  const refresh = useCallback(() => { attempt.current = 0; reader.current?.(); }, []);
  return { ...state, loading, refresh };
}
