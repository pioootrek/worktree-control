"use client";

import { useEffect, useRef } from "react";

export const CONCEAL_AFTER_MS = 60_000;
const INTERACTIONS = ["pointerdown", "pointermove", "keydown", "wheel", "touchmove"] as const;

/** Takes shown values off the page when the tab is hidden and after a minute in which nobody touched the page. */
export function useConceal(shown: boolean, conceal: () => void): void {
  const latest = useRef(conceal);
  useEffect(() => { latest.current = conceal; }, [conceal]);
  useEffect(() => {
    if (!shown) return;
    let timer = window.setTimeout(() => latest.current(), CONCEAL_AFTER_MS);
    const rest = () => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => latest.current(), CONCEAL_AFTER_MS);
    };
    const hidden = () => { if (document.visibilityState === "hidden") latest.current(); };
    for (const event of INTERACTIONS) window.addEventListener(event, rest, { capture: true, passive: true });
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.clearTimeout(timer);
      for (const event of INTERACTIONS) window.removeEventListener(event, rest, { capture: true });
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [shown]);
}
