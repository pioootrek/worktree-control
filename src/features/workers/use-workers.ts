"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import type { ProjectWorker } from "@/shared/contracts/remote-results";
import { WorkersFailure, type WorkersSession } from "./use-workers-session";
import { nextReadIn } from "./worker-model";

interface State {
  /** Undefined until the first answer; null when the session may not see them. */
  value: ProjectWorker[] | null | undefined;
  receivedAt: number;
  failure: WorkersFailure | null;
}
export interface WorkersRead extends State { loading: boolean; refresh: () => void }

/** Hears of every answer as it arrives. */
export type ObserveWorkers = (workers: readonly ProjectWorker[], askedAt: number) => void;

/** A regained focus and a tab shown again come together. */
const FOCUS_REST_MS = 2_000;
const RETRY_MS = 5_000, RETRY_MAX_MS = 60_000;

/**
 * The workers of a project. No event tells of a worker's contact, so they are read again at a steady pace while the page
 * is shown, more often while a worker has yet to report for the first time. A failure keeps what was read, as stale,
 * unless access itself was refused.
 */
export function useWorkers(session: WorkersSession, projectId: string, observer: RefObject<ObserveWorkers | null>): WorkersRead {
  const [state, setState] = useState<State>({ value: undefined, receivedAt: 0, failure: null });
  const [loading, setLoading] = useState(true);
  const reader = useRef<(() => void) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let timer: number | null = null;
    let busy = false, again = false;
    let attempt = 0, failures = 0, startedAt = 0;
    const plan = (wait: number) => { timer = window.setTimeout(() => { attempt += 1; void read(); }, wait); };
    const read = async () => {
      if (timer !== null) { window.clearTimeout(timer); timer = null; }
      if (busy) { again = true; return; }
      // Nobody looks at the answer; the page asks when it is shown again.
      if (document.hidden) return;
      busy = true;
      setLoading(true);
      let wait: number | null = null;
      do {
        again = false;
        startedAt = Date.now();
        const askedAt = startedAt;
        try {
          const value = await session.list(projectId, controller.signal);
          if (controller.signal.aborted) return;
          failures = 0;
          wait = nextReadIn(value ?? [], attempt);
          setState({ value, receivedAt: Date.now(), failure: null });
          observer.current?.(value ?? [], askedAt);
        } catch (cause) {
          if (controller.signal.aborted) return;
          if (!(cause instanceof WorkersFailure)) throw cause;
          wait = cause.read === "busy" || cause.read === "unavailable" ? Math.min(RETRY_MS * 2 ** failures++, RETRY_MAX_MS) : null;
          setState(current => ({ ...current, value: cause.read === "access" ? undefined : current.value, failure: cause }));
        }
      } while (again);
      busy = false;
      setLoading(false);
      if (wait !== null) plan(wait);
    };
    const returned = () => { if (!document.hidden && Date.now() - startedAt > FOCUS_REST_MS) void read(); };
    reader.current = () => { attempt = 0; void read(); };
    void read();
    window.addEventListener("focus", returned);
    document.addEventListener("visibilitychange", returned);
    return () => {
      controller.abort();
      reader.current = null;
      if (timer !== null) window.clearTimeout(timer);
      window.removeEventListener("focus", returned);
      document.removeEventListener("visibilitychange", returned);
    };
  }, [observer, projectId, session]);

  return { ...state, loading, refresh: useCallback(() => reader.current?.(), []) };
}
