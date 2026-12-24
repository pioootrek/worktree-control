"use client";

import { useCallback, useEffect, useState } from "react";

import { addressOf, viewAt, type ViewAddress, type ViewId } from "./view-address";

export type OpenView = (view: ViewId, options?: { rolesProject?: string }) => void;

/** The view the address names, and the way to another one, which the browser's Back undoes. For the browser only. */
export function useViewAddress(): [ViewAddress, OpenView] {
  const [address, setAddress] = useState(() => viewAt(window.location.search));
  useEffect(() => {
    const sync = () => setAddress(viewAt(window.location.search));
    window.addEventListener("popstate", sync);
    return () => window.removeEventListener("popstate", sync);
  }, []);
  const open = useCallback<OpenView>((view, { rolesProject = null } = {}) => {
    setAddress({ view, rolesProject });
    const href = addressOf(view, window.location.href, rolesProject);
    if (href !== window.location.href) window.history.pushState(null, "", href);
    window.scrollTo({ top: 0, behavior: "instant" });
  }, []);
  return [address, open];
}
