"use client";

import { useCallback, useEffect, useRef } from "react";

/**
 * Keeps the keyboard where the user acted, although the action, its answer or the next read takes the used control away.
 * `keep` names the places to go to, the best one first; `move` goes there at once. An earlier place that comes later, such
 * as the row of a new schedule, still gets the focus. The user's next key or click ends it.
 */
export function useFocusPlace() {
  const places = useRef<readonly string[]>([]);
  /** The control focused here, as long as the user did nothing else. */
  const put = useRef<HTMLElement | null>(null);

  const settle = useCallback((move: boolean) => {
    const found = places.current.map(place => document.querySelector<HTMLElement>(place)).find(control => control?.matches(":not(:disabled)"));
    const active = document.activeElement;
    if (!found || found === active) return;
    const lost = active === null || active === document.body || active === put.current || active.matches(":disabled");
    if (!move && !lost) return;
    found.focus({ preventScroll: !move });
    put.current = found;
  }, []);

  useEffect(() => {
    const forget = () => { places.current = []; put.current = null; };
    document.addEventListener("pointerdown", forget, true);
    document.addEventListener("keydown", forget, true);
    return () => {
      document.removeEventListener("pointerdown", forget, true);
      document.removeEventListener("keydown", forget, true);
    };
  }, []);
  // Whatever was drawn may have taken the focused control away or brought a better place.
  useEffect(() => settle(false));

  const keep = useCallback((...next: string[]) => { places.current = next; put.current = null; }, []);
  const move = useCallback((...next: string[]) => {
    keep(...next);
    requestAnimationFrame(() => settle(true));
  }, [keep, settle]);
  return { keep, move };
}

/** Where the exports view puts the focus. */
export const PLACES = Object.freeze({
  create: "[data-export-new]",
  schedulesTab: '[data-export-tab="schedules"]',
  resultsTab: '[data-export-tab="results"]',
  save: "[data-export-save]",
  older: "[data-export-older]",
  end: "[data-export-end]",
  edit: (scheduleId: string) => `[data-export-edit="${CSS.escape(scheduleId)}"]`,
  anyOf: (scheduleId: string) => `[data-export-schedule="${CSS.escape(scheduleId)}"] button:not(:disabled)`,
  toggle: (scheduleId: string) => `[data-export-schedule="${CSS.escape(scheduleId)}"] [role=switch]`,
});
