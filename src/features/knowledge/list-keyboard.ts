import type { KeyboardEvent } from "react";

const withModifier = (event: KeyboardEvent) => event.altKey || event.ctrlKey || event.metaKey || event.shiftKey;

/**
 * The row a key moves to, or null when the key does not move. `focused` is -1
 * while no row has the focus; the open row, or the first one, comes first then.
 */
export function nextRow(key: string, focused: number, open: number, count: number): number | null {
  if (count === 0) return null;
  if (key === "Home") return 0;
  if (key === "End") return count - 1;
  if (key !== "ArrowDown" && key !== "ArrowUp") return null;
  if (focused < 0) return Math.max(open, 0);
  return Math.min(Math.max(focused + (key === "ArrowDown" ? 1 : -1), 0), count - 1);
}

/** Moves the focus between the links of a list; Enter opens the focused link as any link. */
export function moveInList(event: KeyboardEvent<HTMLElement>, selector: string) {
  if (event.defaultPrevented || withModifier(event)) return;
  const links = Array.from(event.currentTarget.querySelectorAll<HTMLAnchorElement>(selector));
  const next = nextRow(event.key, links.findIndex(link => link === document.activeElement),
    links.findIndex(link => link.getAttribute("aria-current") === "true"), links.length);
  if (next === null) return;
  event.preventDefault();
  links[next].focus();
}

/** Escape closes the reader unless it belongs to a field, or to a dialog or menu, whose events also bubble here. */
export function closesReader(event: KeyboardEvent<HTMLElement>): boolean {
  if (event.key !== "Escape" || event.defaultPrevented || withModifier(event)) return false;
  return event.target instanceof Element && event.currentTarget.contains(event.target) && !event.target.closest("input, textarea");
}
