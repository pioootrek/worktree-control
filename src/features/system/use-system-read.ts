"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { SystemReadId } from "@/features/projects/project-reads-client";
import { useI18n } from "@/i18n/provider";
import type { SystemResult } from "@/shared/contracts/system-results";
import { SystemFailure, systemFailureMessage, type SystemSession } from "./system-session";

interface State<N extends SystemReadId> {
  /** Null until the first read answered. A refusal of access clears it; another failure keeps it, as stale. */
  value: SystemResult<N> | null;
  receivedAt: number;
  failure: string | null;
}

export interface SystemRead<N extends SystemReadId> extends State<N> {
  loading: boolean;
  refresh: () => void;
}

/**
 * One system read of a mounted view, which drops its value when it is disabled: it reads when it is enabled, when
 * `revision` changes and on `refresh`, one read at a time, and once more after it for changes made meanwhile. Mount it
 * per target: a view of another registration or worktree needs another key.
 */
export function useSystemRead<N extends SystemReadId>(session: SystemSession | null, operation: N, input: object,
  { enabled = true, revision }: { enabled?: boolean; revision: unknown }): SystemRead<N> {
  const { t } = useI18n();
  const [state, setState] = useState<State<N>>({ value: null, receivedAt: 0, failure: null });
  const [loading, setLoading] = useState(false);
  // What a disabled read gave before is not shown again: its permission may be gone.
  const [wasEnabled, setWasEnabled] = useState(enabled);
  if (wasEnabled !== enabled) {
    setWasEnabled(enabled);
    setState({ value: null, receivedAt: 0, failure: null });
    setLoading(false);
  }
  const request = JSON.stringify(input);
  const reader = useRef<(() => void) | null>(null);
  const texts = useRef(t);
  useEffect(() => { texts.current = t; }, [t]);

  useEffect(() => {
    if (!session || !enabled) return;
    const controller = new AbortController();
    let busy = false;
    let again = false;
    const read = async () => {
      if (busy) { again = true; return; }
      busy = true;
      setLoading(true);
      do {
        again = false;
        try {
          const value = await session.read(operation, JSON.parse(request) as object, controller.signal);
          if (controller.signal.aborted) return;
          setState({ value, receivedAt: Date.now(), failure: null });
        } catch (cause) {
          if (controller.signal.aborted) return;
          const refused = cause instanceof SystemFailure && cause.read === "access";
          const failure = systemFailureMessage(cause, texts.current("system.read.failed"));
          setState(current => ({ ...current, value: refused ? null : current.value, failure }));
        }
      } while (again);
      busy = false;
      setLoading(false);
    };
    reader.current = () => void read();
    return () => { controller.abort(); reader.current = null; };
  }, [enabled, operation, request, session]);

  useEffect(() => { if (enabled) reader.current?.(); }, [enabled, operation, request, revision, session]);

  return { ...state, loading, refresh: useCallback(() => reader.current?.(), []) };
}
