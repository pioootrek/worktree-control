"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { RemoteResult } from "@/shared/contracts/remote-results";
import type { RequestSearch } from "./request-model";
import { WorkersFailure, type WorkersSession } from "./use-workers-session";
import { rereadIn } from "./worker-model";

type Page = RemoteResult<"remote_verification.list">;
interface State {
  /** Whose answer it is. */
  session: WorkersSession | null;
  /** The search this answers. */
  key: string | null;
  /** Null until the first answer, and once access was refused. */
  page: Page | null;
  receivedAt: number;
  failure: WorkersFailure | null;
}
export interface RequestsRead extends Omit<State, "session" | "key"> { reload: () => void }

const UNREAD: State = { session: null, key: null, page: null, receivedAt: 0, failure: null };

/**
 * One page of the tests sent to a project's workers. It has no timer: it is read when the search changes, and again
 * after every read of the workers (`reads`). What falls due in a hidden tab waits until it is shown. An answer belongs to
 * its session and search alone, so nothing of another login, project, filter or page is shown while the next one is on
 * its way. A search that was left, also for null, which reads nothing, starts without an answer when it comes back.
 * `scope`: what else makes an earlier answer worthless.
 */
export function useRequests(session: WorkersSession, search: RequestSearch | null, reads: number, scope = ""): RequestsRead {
  const key = search === null ? null : JSON.stringify([search, scope]);
  const [state, setState] = useState<State>(UNREAD);
  const reader = useRef<{ follow: () => void; reload: () => void } | null>(null);

  // Before the effect that reads: a new search that came with a read of the workers finds no reader here, and asks once.
  const seen = useRef(reads);
  useEffect(() => {
    if (seen.current === reads) return;
    seen.current = reads;
    reader.current?.follow();
  }, [reads]);

  useEffect(() => {
    if (key === null) return;
    const [wanted] = JSON.parse(key) as [RequestSearch, string];
    const controller = new AbortController();
    let busy = false, again = false, due = false;
    let failures = 0, notBefore = 0;
    const read = async () => {
      if (busy) { again = true; return; }
      busy = true;
      do {
        again = false;
        due = document.hidden;
        if (due) break;
        try {
          const page = await session.requests(wanted, controller.signal);
          if (controller.signal.aborted) return;
          failures = notBefore = 0;
          setState({ session, key, page, receivedAt: Date.now(), failure: null });
        } catch (cause) {
          if (controller.signal.aborted) return;
          if (!(cause instanceof WorkersFailure)) throw cause;
          notBefore = Date.now() + (rereadIn(cause.read, failures++) ?? Infinity);
          setState(before => (before.session === session && before.key === key && cause.read !== "access" ? { ...before, failure: cause } : { ...UNREAD, session, key, failure: cause }));
        }
      } while (again);
      busy = false;
    };
    reader.current = { follow: () => { if (Date.now() >= notBefore) void read(); }, reload: () => void read() };
    const returned = () => { if (due && !document.hidden) void read(); };
    void read();
    document.addEventListener("visibilitychange", returned);
    return () => {
      controller.abort();
      // The same search may come back, and what it said before must not stand there until it is answered anew.
      setState(UNREAD);
      document.removeEventListener("visibilitychange", returned);
      reader.current = null;
    };
  }, [key, session]);

  const { page, receivedAt, failure } = state.session === session && state.key === key ? state : UNREAD;
  return { page, receivedAt, failure, reload: useCallback(() => reader.current?.reload(), []) };
}
