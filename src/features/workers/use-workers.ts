"use client";

import { useCallback, useEffect, useRef, useState, type RefObject } from "react";

import type { ProjectWorker } from "@/shared/contracts/remote-results";
import { WorkersFailure, type WorkersSession } from "./use-workers-session";
import { nextReadIn, rereadIn } from "./worker-model";

interface State {
  /** Undefined until the first answer; null when the session may not see them. */
  value: ProjectWorker[] | null | undefined;
  /** When the last answer was asked for, and when it came. */
  askedAt: number;
  receivedAt: number;
  failure: WorkersFailure | null;
  /** How many reads have ended, however they did: what else the page shows of the project is read after each. */
  reads: number;
}
export interface WorkersRead extends State { refresh: () => void }

/** Hears of every answer as it arrives. */
export type ObserveWorkers = (workers: readonly ProjectWorker[], askedAt: number) => void;

/** A regained focus and a tab shown again come together. */
const FOCUS_REST_MS = 2_000;

/**
 * The workers of a project. No event tells of a worker's contact, so they are read again at a steady pace while the page
 * is shown, more often while the user waits for the first contact of one, `awaited`. A failure keeps what was read, as
 * stale, unless access itself was refused. This is the only timer of the view: `useRequests` follows its `reads`.
 */
export function useWorkers(session: WorkersSession, projectId: string, observer: RefObject<ObserveWorkers | null>, awaited: RefObject<string | null>): WorkersRead {
  const [state, setState] = useState<State>({ value: undefined, askedAt: 0, receivedAt: 0, failure: null, reads: 0 });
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
      let wait: number | null = null;
      do {
        again = false;
        startedAt = Date.now();
        const askedAt = startedAt;
        try {
          const value = await session.list(projectId, controller.signal);
          if (controller.signal.aborted) return;
          failures = 0;
          wait = nextReadIn(value ?? [], awaited.current, attempt);
          setState(({ reads }) => ({ value, askedAt, receivedAt: Date.now(), failure: null, reads: reads + 1 }));
          observer.current?.(value ?? [], askedAt);
        } catch (cause) {
          if (controller.signal.aborted) return;
          if (!(cause instanceof WorkersFailure)) throw cause;
          wait = rereadIn(cause.read, failures++);
          setState(current => ({ ...current, value: cause.read === "access" ? undefined : current.value, failure: cause, reads: current.reads + 1 }));
        }
      } while (again);
      busy = false;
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
  }, [awaited, observer, projectId, session]);

  return { ...state, refresh: useCallback(() => reader.current?.(), []) };
}
