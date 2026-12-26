"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { LargeRequestPriority } from "@/features/projects/large-request-gate";
import { inMotion, nextReadIn, slowing, type BackupOverview, type RemoteStatus } from "./backup-model";
import { BackupsFailure, type BackupsSession } from "./use-backups-session";

interface State {
  overview: BackupOverview | null;
  /** The transfers off this host; null while they were never read. */
  remote: RemoteStatus | null;
  /** When the read that brought them was sent, on the clock of `performance.now()`. */
  remoteAskedAt: number;
  receivedAt: number;
  failure: BackupsFailure | null;
  /** The transfers alone could not be read. */
  remoteFailure: BackupsFailure | null;
}

export interface BackupsRead extends State {
  loading: boolean;
  /** Reads again, and once more for what changed while a read was on its way. */
  refresh: () => void;
}

/** A regained focus and a tab shown again come together, and may follow a read the user just asked for. */
const FOCUS_REST_MS = 2_000;
/** A failure that passes by itself, so the read is repeated. */
const passes = (failure: BackupsFailure | null): boolean => failure?.read === "busy" || failure?.read === "unavailable";
const failureOf = (cause: unknown): BackupsFailure => { if (cause instanceof BackupsFailure) return cause; throw cause; };

/**
 * The copies, their requests and their transfers. No event tells of them, so they are read when the view opens, on
 * `refresh`, when the window comes back, right after the next copy or transfer is due and at a slowing pace while one
 * runs; never while the page is hidden. A failure keeps what was read, as stale, unless access itself was refused.
 * `paused`: the controller stops for a restore, so nothing is asked by itself.
 */
export function useBackups(session: BackupsSession, paused: boolean): BackupsRead {
  const [state, setState] = useState<State>({ overview: null, remote: null, remoteAskedAt: 0, receivedAt: 0, failure: null, remoteFailure: null });
  const [loading, setLoading] = useState(true);
  const reader = useRef<((priority: LargeRequestPriority) => void) | null>(null);
  /** Reads in a row that no one asked for, while something is going on or the controller refuses. */
  const attempt = useRef(0);
  /** Whether the row is one of failures; the next row starts at the first pace again. */
  const failing = useRef(false);
  const held = useRef(paused);
  useEffect(() => { held.current = paused; }, [paused]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    let busy = false;
    let again: LargeRequestPriority | null = null;
    let startedAt = 0;
    const read = async (asked: LargeRequestPriority) => {
      if (busy) { if (again !== "high") again = asked; return; }
      busy = true;
      setLoading(true);
      let next: LargeRequestPriority | null = asked;
      while (next !== null) {
        again = null;
        startedAt = Date.now();
        const askedAt = performance.now();
        const [overview, remote] = await Promise.allSettled([session.read("backup.overview", {}, signal, next), session.read("backup.remote_status", {}, signal)]);
        if (signal.aborted) return;
        const failure = overview.status === "rejected" ? failureOf(overview.reason) : null;
        const remoteFailure = remote.status === "rejected" ? failureOf(remote.reason) : null;
        const refused = failure?.read === "access";
        setState(current => ({
          overview: overview.status === "fulfilled" ? overview.value : refused ? null : current.overview,
          remote: remote.status === "fulfilled" ? remote.value : refused || remoteFailure?.read === "access" ? null : current.remote,
          remoteAskedAt: remote.status === "fulfilled" ? askedAt : current.remoteAskedAt,
          receivedAt: overview.status === "fulfilled" ? Date.now() : current.receivedAt, failure, remoteFailure,
        }));
        next = again;
      }
      busy = false;
      setLoading(false);
    };
    const returned = () => { if (!document.hidden && !held.current && Date.now() - startedAt > FOCUS_REST_MS) void read("low"); };
    reader.current = priority => void read(priority);
    void read("high");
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
    if (paused) return;
    const { overview, remote, failure, remoteFailure } = state;
    const passing = passes(failure) || (failure === null && passes(remoteFailure));
    if (failing.current !== passing) { failing.current = passing; attempt.current = 0; }
    const wait = passing ? slowing(attempt.current) : failure === null && overview !== null ? nextReadIn(overview, remote, Date.now(), attempt.current) : null;
    if (wait === null) return;
    const timer = window.setTimeout(() => {
      attempt.current = passing || (overview !== null && inMotion(overview, remote, Date.now())) ? attempt.current + 1 : 0;
      if (!document.hidden) reader.current?.("low");
    }, wait);
    return () => window.clearTimeout(timer);
  }, [paused, state]);

  const refresh = useCallback(() => { attempt.current = 0; reader.current?.("high"); }, []);
  return { ...state, loading, refresh };
}
