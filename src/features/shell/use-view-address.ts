"use client";

import { useCallback, useEffect, useState } from "react";

import { addressOf, viewAt, type ViewId } from "./view-address";

/** The view the address names, and the way to another one, which the browser's Back undoes. For the browser only. */
export function useViewAddress(): [ViewId, (view: ViewId) => void] {
  const [view, setView] = useState(() => viewAt(window.location.search));
  useEffect(() => {
    const sync = () => setView(viewAt(window.location.search));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  const open = useCallback((next: ViewId) => {
    setView(next);
    const href = addressOf(next, window.location.href);
    if (href !== window.location.href) window.history.pushState(null, "", href);
    window.scrollTo({ top: 0, behavior: "instant" });
  }, []);
  return [view, open];
}
