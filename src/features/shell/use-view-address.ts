"use client";

import { useCallback, useEffect, useState } from "react";

import { addressOf, viewAt, withProject, type ViewAddress, type ViewId } from "./view-address";

export type OpenView = (view: ViewId, options?: { rolesProject?: string }) => void;

/** `leaving` is the project on screen until now; the entry left behind names it, so that Back shows it again. */
type OpenAddress = (address: ViewAddress & { view: ViewId }, leaving: string | null) => void;

/** The view and project the address names, and the way to others, which the browser's Back undoes. For the browser only. */
export function useViewAddress(): [ViewAddress, OpenAddress] {
  const [address, setAddress] = useState(() => viewAt(window.location.search));
  useEffect(() => {
    const sync = () => setAddress(viewAt(window.location.search));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  const open = useCallback<OpenAddress>((next, leaving) => {
    setAddress(next);
    const current = window.location.href;
    const named = leaving !== null && viewAt(window.location.search).project === null ? withProject(current, leaving) : current;
    const href = addressOf(next.view, current, next);
    if (named !== current) window.history.replaceState(null, "", named);
    if (href !== named) window.history.pushState(null, "", href);
    window.scrollTo({ top: 0, behavior: "instant" });
  }, []);
  return [address, open];
}

/** Takes the project out of the address on screen, for a session that ended. */
export function forgetAddressedProject(): void {
  window.history.replaceState(null, "", withProject(window.location.href, null));
}
