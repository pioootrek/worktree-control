"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { RemoteResult } from "@/shared/contracts/remote-results";
import type { RequestSearch } from "./request-model";
import { WorkersFailure, type WorkersSession } from "./use-workers-session";
import { rereadIn } from "./worker-model";

type Page = RemoteResult<"remote_verification.list">;
interface State {
  /** The search this answers. */
  key: string | null;
  /** Null until the first answer, and once access was refused. */
  page: Page | null;
  receivedAt: number;
  failure: WorkersFailure | null;
}
export interface RequestsRead extends Omit<State, "key"> { reload: () => void }

const UNREAD: State = { key: null, page: null, receivedAt: 0, failure: null };

/**
 * One page of the tests sent to a project's workers. It has no timer: it is read when the search changes, and again
 * after every read of the workers (`reads`), which already rests in a hidden tab. An answer belongs to its search alone,
 * so nothing of another project, filter or page is shown while the next one is on its way. A null search reads nothing.
 * `scope`: what else makes an earlier answer worthless.
 */
export function useRequests(session: WorkersSession, search: RequestSearch | null, reads: number, scope = ""): RequestsRead {
  const key = search === null ? null : JSON.stringify([search, scope]);
  const [state, setState] = useState<State>(UNREAD);
  const reader = useRef<{ follow: () => void; reload: () => void } | null>(null);

  useEffect(() => {
    if (key === null) return;
    const [wanted] = JSON.parse(key) as [RequestSearch, string];
    const controller = new AbortController();
    let busy = false, again = false;
    let failures = 0, notBefore = 0;
    const read = async () => {
      if (busy) { again = true; return; }
      busy = true;
      do {
        again = false;
        try {
          const page = await session.requests(wanted, controller.signal);
          if (controller.signal.aborted) return;
          failures = notBefore = 0;
          setState({ key, page, receivedAt: Date.now(), failure: null });
        } catch (cause) {
          if (controller.signal.aborted) return;
          if (!(cause instanceof WorkersFailure)) throw cause;
          notBefore = Date.now() + (rereadIn(cause.read, failures++) ?? Infinity);
          setState(({ key: before, page, receivedAt }) => (before === key && cause.read !== "access" ? { key, page, receivedAt, failure: cause } : { ...UNREAD, key, failure: cause }));
        }
      } while (again);
      busy = false;
    };
    reader.current = { follow: () => { if (Date.now() >= notBefore) void read(); }, reload: () => void read() };
    void read();
    return () => {
      controller.abort();
      reader.current = null;
    };
  }, [key, session]);

  const seen = useRef(reads);
  useEffect(() => {
    if (seen.current === reads) return;
    seen.current = reads;
    reader.current?.follow();
  }, [reads]);

  const { page, receivedAt, failure } = state.key === key ? state : UNREAD;
  return { page, receivedAt, failure, reload: useCallback(() => reader.current?.reload(), []) };
}
