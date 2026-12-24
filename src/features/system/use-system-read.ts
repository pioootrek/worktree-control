"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { SystemReadId } from "@/features/projects/project-reads-client";
import type { ReadFailure } from "@/features/projects/project-management-model";
import { useI18n } from "@/i18n/provider";
import type { SystemResult } from "@/shared/contracts/system-results";
import { SystemFailure, systemFailureMessage, type SystemSession } from "./system-session";

export const SYSTEM_POLL_MS = 3_000;
/** A poll that saw no end after this many reads stops; the user's refresh starts it again. */
export const SYSTEM_POLL_LIMIT = 40;

interface State<N extends SystemReadId> {
  /** Null until the first read answered. A refusal of access clears it; another failure keeps it, as stale. */
  value: SystemResult<N> | null;
  receivedAt: number;
  failure: string | null;
  kind: ReadFailure | null;
  polls: number;
}

export interface SystemRead<N extends SystemReadId> extends State<N> {
  loading: boolean;
  /** The poll gave up while the value still asked for one. */
  exhausted: boolean;
  refresh: () => void;
}

/**
 * One system read of a mounted view, which drops its value when it is disabled: it reads when it is enabled, when `revision` changes and on `refresh`, one read
 * at a time, and once more after it for changes made meanwhile. While `polls` accepts the value it reads again at
 * `every`, only on a visible page and at most `limit` times. Mount it per target: a view of another
 * registration or worktree needs another key.
 */
export function useSystemRead<N extends SystemReadId>(session: SystemSession | null, operation: N, input: object,
  { enabled = true, revision = null, polls, every = SYSTEM_POLL_MS, limit = SYSTEM_POLL_LIMIT }: {
    enabled?: boolean; revision?: unknown; polls?: (value: SystemResult<N>) => boolean; every?: number; limit?: number;
  } = {}): SystemRead<N> {
  const { t } = useI18n();
  const [state, setState] = useState<State<N>>({ value: null, receivedAt: 0, failure: null, kind: null, polls: 0 });
  const [loading, setLoading] = useState(false);
  // What a disabled read gave before is not shown again: its permission may be gone.
  const [wasEnabled, setWasEnabled] = useState(enabled);
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled);
    setState({ value: null, receivedAt: 0, failure: null, kind: null, polls: 0 });
    setLoading(false);
  }
  const request = JSON.stringify(input);
  const reader = useRef<((poll: boolean) => void) | null>(null);
  const texts = useRef(t);
  useEffect(() => { texts.current = t; }, [t]);

  useEffect(() => {
    if (!session || !enabled) return;
    const controller = new AbortController();
    let busy = false;
    let again = false;
    const read = async (poll: boolean) => {
      if (busy) { again ||= !poll; return; }
      busy = true;
      setLoading(true);
      do {
        again = false;
        const counted = (current: State<N>) => (poll ? current.polls + 1 : 0);
        try {
          const value = await session.read(operation, JSON.parse(request) as object, controller.signal);
          if (controller.signal.aborted) return;
          setState(current => ({ value, receivedAt: Date.now(), failure: null, kind: null, polls: counted(current) }));
        } catch (cause) {
          if (controller.signal.aborted) return;
          const kind = cause instanceof SystemFailure ? cause.read : null;
          const failure = systemFailureMessage(cause, texts.current("system.read.failed"));
          setState(current => ({ ...current, value: kind === "access" ? null : current.value, failure, kind, polls: counted(current) }));
        }
      } while (again);
      busy = false;
      setLoading(false);
    };
    reader.current = poll => void read(poll);
    return () => { controller.abort(); reader.current = null; };
  }, [enabled, operation, request, session]);

  useEffect(() => { if (enabled) reader.current?.(false); }, [enabled, operation, request, revision, session]);

  const waiting = enabled && state.value !== null && polls?.(state.value) === true;
  const exhausted = waiting && state.polls >= limit;
  useEffect(() => {
    if (!waiting || exhausted) return;
    const timer = window.setInterval(() => { if (!document.hidden) reader.current?.(true); }, every);
    return () => window.clearInterval(timer);
  }, [every, exhausted, waiting]);

  return { ...state, loading, exhausted, refresh: useCallback(() => reader.current?.(false), []) };
}
