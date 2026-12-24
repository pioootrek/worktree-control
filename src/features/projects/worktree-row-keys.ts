"use client";

import { type KeyboardEvent as ReactKeyboardEvent, useCallback, useEffect, useRef } from "react";

import { singleKeysEnabled } from "@/features/commands/shortcut-setting";
import { isModifierKey } from "@/features/commands/shortcuts";
import type { WorktreeActionId } from "./worktree-actions";

/** Letters that act on the focused row. A claim has none: it changes what other sessions may do. */
export const ACTION_KEYS: Partial<Record<WorktreeActionId, string>> = { open: "o", start: "s", switch: "s", restart: "r", stop: "x" };
export const COPY_KEYS = { branch: "c", path: "p" } as const;

/** A `g` starts a page-wide shortcut for this long; the letter after it is not the list's. */
const PAGE_SHORTCUT_MS = 1_000;

export const hasModifier = (event: Pick<KeyboardEvent, "altKey" | "ctrlKey" | "metaKey" | "shiftKey">) =>
  event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;

/** The row a key moves to, or null when it does not move. Letters move only while they belong to the list. */
export function rowStep(key: string, focused: number, count: number, letters: boolean): number | null {
  if (count === 0) return null;
  const down = key === "ArrowDown" || letters && key === "j";
  if (down || key === "ArrowUp" || letters && key === "k") return Math.min(Math.max(focused + (down ? 1 : -1), 0), count - 1);
  return key === "Home" ? 0 : key === "End" ? count - 1 : null;
}

/** Tells whether the letter being pressed belongs to the list: single keys are on and it does not end a page-wide shortcut. */
export function useListLetters(): () => boolean {
  const free = useRef(true);
  useEffect(() => {
    let prefixAt = -Infinity;
    const note = (event: KeyboardEvent) => {
      if (isModifierKey(event.key)) return;
      free.current = singleKeysEnabled() && event.timeStamp - prefixAt > PAGE_SHORTCUT_MS;
      prefixAt = event.key === "g" && !hasModifier(event) ? event.timeStamp : -Infinity;
    };
    // Before every other listener, so the answer holds for the event they handle.
    window.addEventListener("keydown", note, true);
    return () => window.removeEventListener("keydown", note, true);
  }, []);
  return useCallback(() => free.current, []);
}

/** Moves the focus between the rows of a table by the button that opens each; Enter is the button's own key. */
export function useRowKeys(button: string): (event: ReactKeyboardEvent<HTMLElement>) => void {
  const lettersFree = useListLetters();
  return useCallback((event) => {
    if (event.defaultPrevented || hasModifier(event) || event.nativeEvent.isComposing) return;
    const buttons = [...event.currentTarget.querySelectorAll<HTMLElement>(button)];
    const focused = buttons.findIndex(({ parentElement }) => parentElement?.closest("tr")?.contains(event.target as Node));
    const next = focused < 0 ? null : rowStep(event.key, focused, buttons.length, lettersFree());
    if (next === null) return;
    event.preventDefault();
    buttons[next].focus();
  }, [button, lettersFree]);
}
