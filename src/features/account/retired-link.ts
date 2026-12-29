"use client";

import { useCallback, useEffect, useState } from "react";

/** Whether a part of a fragment gives `token` a value. Only the name is decoded, never the value. */
function assignsToken(part: string): boolean {
  const value = part.indexOf("=");
  return value >= 0 && new URLSearchParams(part.slice(0, value)).has("token");
}

/**
 * The address without the secrets of a retired sign-in link, `#token=<secret>`, or null when it carries none. Everything
 * else stays as it is written, also the anchor of a heading, such as `#token`, which has no value. The address stays a
 * whole one: a path that begins with `//` alone would name another host.
 */
export function withoutRetiredLink(href: string): string | null {
  const start = href.indexOf("#");
  if (start < 0) return null;
  const parts = href.slice(start + 1).split("&");
  const kept = parts.filter(part => !assignsToken(part));
  if (kept.length === parts.length) return null;
  const fragment = kept.join("&");
  return href.slice(0, start) + (fragment && `#${fragment}`);
}

/**
 * The state of the history entry on screen, to be written again. The router takes a state with its mark `__NA` for its own
 * and would keep the old address; it adds the mark itself to a state without one.
 */
function entryState(): unknown {
  const state = window.history.state;
  return state?.__NA ? { ...state, __NA: undefined } : state;
}

/**
 * Earlier versions signed in with a link that carried a secret. No address does so any more: the secret is never read,
 * and it leaves the address and its history entry, also when the link opens in a page already loaded.
 * The rest of the address and the state of the entry stay.
 */
export function useRetiredLink(): { retiredLink: boolean; forgetRetiredLink: () => void } {
  const [retiredLink, setRetiredLink] = useState(false);
  useEffect(() => {
    const clear = () => {
      const address = withoutRetiredLink(window.location.href);
      if (address === null) return;
      window.history.replaceState(entryState(), "", address);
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
