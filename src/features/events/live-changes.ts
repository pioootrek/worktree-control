"use client";

import { createContext, useContext, useEffect, useRef, useState } from "react";

import { eventKinds, type EventKind } from "@/shared/contracts/event-operations";

/** Something changed; an empty `registrationIds` means every registration. */
export interface LiveChange { kinds: readonly EventKind[]; registrationIds: readonly string[] }

/** What the tab's one event stream reports, for the mounted panels that read their own data. */
export interface ChangeFeed {
  publish: (change: LiveChange) => void;
  subscribe: (listener: (change: LiveChange) => void) => () => void;
}

/** Changes may have been missed: every panel reads again. */
export const EVERYTHING_CHANGED: LiveChange = Object.freeze({ kinds: eventKinds, registrationIds: [] });

export function createChangeFeed(): ChangeFeed {
  const listeners = new Set<(change: LiveChange) => void>();
  return {
    publish: change => { for (const listener of [...listeners]) listener(change); },
    subscribe: listener => {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };
}

export const LiveChanges = createContext<ChangeFeed | null>(null);

/** Whether a change is about one of `kinds` and, when a registration is named, about that registration. */
export const concerns = (change: LiveChange, kinds: readonly EventKind[], registrationId: string | null = null): boolean =>
  change.kinds.some(kind => kinds.includes(kind))
  && (registrationId === null || change.registrationIds.length === 0 || change.registrationIds.includes(registrationId));

/** Calls the current `listener` for every change while the component is mounted. */
export function useLiveChange(listener: (change: LiveChange) => void): void {
  const feed = useContext(LiveChanges);
  const latest = useRef(listener);
  useEffect(() => { latest.current = listener; }, [listener]);
  useEffect(() => feed?.subscribe(change => latest.current(change)), [feed]);
}

/** Grows with every change of `kinds` that concerns the registration, for a read that repeats on a new revision. */
export function useChangeRevision(kinds: readonly EventKind[], registrationId: string | null = null): number {
  const [revision, setRevision] = useState(0);
  useLiveChange(change => { if (concerns(change, kinds, registrationId)) setRevision(current => current + 1); });
  return revision;
}
