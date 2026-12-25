"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { USER_BACKUP_PAGE_MAX } from "@/shared/contracts/user-backup-operations";
import { appendResults, mergeResults, type ExportResults } from "./exports-model";
import { ExportsFailure, type ExportsSession } from "./use-exports-session";

const PAGE = 25;

interface State { value: ExportResults | null; receivedAt: number; failure: ExportsFailure | null }

export interface ResultsRead extends State {
  /** What is on its way: the newest results, or the page after the loaded ones. */
  loading: "newest" | "older" | null;
  refresh: () => void;
  older: () => void;
}

/**
 * The results of one schedule, or of all, newest first. A new `revision` reads the newest again and keeps the older
 * pages that still follow them; a page whose place is gone starts the list anew.
 */
export function useResults(session: ExportsSession, scheduleId: string | null, revision: string): ResultsRead {
  const [state, setState] = useState<State>({ value: null, receivedAt: 0, failure: null });
  const [loading, setLoading] = useState<ResultsRead["loading"]>("newest");
  const known = useRef<ExportResults | null>(null);
  const reader = useRef<((older: boolean) => void) | null>(null);

  useEffect(() => {
    const controller = new AbortController();
    let busy = false;
    let again = false;
    const only = scheduleId === null ? {} : { scheduleId };
    const keep = (value: ExportResults) => { known.current = value; setState({ value, receivedAt: Date.now(), failure: null }); };
    const newest = async () => {
      const limit = Math.min(USER_BACKUP_PAGE_MAX, Math.max(PAGE, known.current?.results.length ?? 0));
      const fresh = await session.read("user_backup.status", { ...only, limit }, controller.signal);
      if (!controller.signal.aborted) keep(mergeResults(known.current, fresh));
    };
    const older = async () => {
      const loaded = known.current;
      if (loaded === null || loaded.nextCursor === null) return;
      try {
        const page = await session.read("user_backup.status", { ...only, limit: PAGE, cursor: loaded.nextCursor }, controller.signal);
        if (!controller.signal.aborted) keep(appendResults(loaded, page));
      } catch (cause) {
        if (!(cause instanceof ExportsFailure) || cause.reason !== "invalid_cursor") throw cause;
        // The controller forgot the result the next page follows.
        known.current = null;
        await newest();
      }
    };
    const read = async (next: boolean) => {
      if (busy) { again ||= !next; return; }
      busy = true;
      let wanted = next;
      do {
        again = false;
        setLoading(wanted ? "older" : "newest");
        try {
          await (wanted ? older() : newest());
        } catch (cause) {
          if (controller.signal.aborted) return;
          if (!(cause instanceof ExportsFailure)) throw cause;
          if (cause.read === "access") known.current = null;
          setState(current => ({ value: known.current, receivedAt: current.receivedAt, failure: cause }));
        }
        if (controller.signal.aborted) return;
        wanted = false;
      } while (again);
      busy = false;
      setLoading(null);
    };
    reader.current = next => void read(next);
    return () => { controller.abort(); reader.current = null; known.current = null; };
  }, [scheduleId, session]);

  useEffect(() => { reader.current?.(false); }, [revision, scheduleId, session]);

  return { ...state, loading, refresh: useCallback(() => reader.current?.(false), []), older: useCallback(() => reader.current?.(true), []) };
}
