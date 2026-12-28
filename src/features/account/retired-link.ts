"use client";

import { useCallback, useEffect, useState } from "react";

/**
 * Whether a fragment is the one of a retired sign-in link, `#token=<secret>`. The anchor of a heading, such as `#token`,
 * has no value and is kept.
 */
export function isRetiredLinkFragment(hash: string): boolean {
  return hash.replace(/^#/, "").split("&").some(part => {
    const value = part.indexOf("=");
    return value >= 0 && new URLSearchParams(part.slice(0, value)).has("token");
  });
}

/**
 * Earlier versions signed in with a link that carried a secret. No address does so any more: the secret is never read,
 * and its fragment leaves the address and its history entry, also when the link opens in a page already loaded.
 * Every other fragment and the rest of the address stay.
 */
export function useRetiredLink(): { retiredLink: boolean; forgetRetiredLink: () => void } {
  const [retiredLink, setRetiredLink] = useState(false);
  useEffect(() => {
    const clear = () => {
      if (!isRetiredLinkFragment(window.location.hash)) return;
      window.history.replaceState(null, "", `${window.location.pathname}${window.location.search}`);
      setRetiredLink(true);
    };
    // After the effects of this mount, among which the router starts to follow the history; it would keep the old address otherwise.
    const first = window.setTimeout(clear, 0);
    // Capturing, so that no other listener remembers the address before it is cleared.
    window.addEventListener("popstate", clear, { capture: true });
    window.addEventListener("hashchange", clear, { capture: true });
    return () => {
      window.clearTimeout(first);
      window.removeEventListener("popstate", clear, { capture: true });
      window.removeEventListener("hashchange", clear, { capture: true });
    };
  }, []);
  const forgetRetiredLink = useCallback(() => setRetiredLink(false), []);
  return { retiredLink, forgetRetiredLink };
}
