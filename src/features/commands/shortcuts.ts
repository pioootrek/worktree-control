export const PALETTE_SHORTCUT = "mod+k";
export const SEARCH_SHORTCUT = "/";

const SEQUENCE_WINDOW_MS = 1_000;

type KeyPress = Pick<KeyboardEvent, "key" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey">;

export type ShortcutResult = { state: "none" } | { state: "pending" } | { state: "match"; shortcut: string };

const isLetter = (key: string) => key.length === 1 && key.toLowerCase() !== key.toUpperCase();

/** `Ctrl+K`, or `⌘K` on Apple platforms, where `Ctrl+K` edits text. */
export function isPaletteKey(event: KeyPress, apple: boolean): boolean {
  return event.key.toLowerCase() === "k" && !event.altKey && !event.shiftKey
    && (apple ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey);
}

export const isModifierKey = (key: string) => ["Shift", "Control", "Alt", "AltGraph", "Meta", "CapsLock"].includes(key);

/** Follows single keys and sequences. An unknown second key ends its sequence and never runs as a shortcut of its own. */
export function createShortcutSequence() {
  let started: { keys: string; at: number } | null = null;

  return {
    reset() { started = null; },
    press(event: KeyPress, shortcuts: readonly string[], at: number): ShortcutResult {
      const previous = started && at - started.at <= SEQUENCE_WINDOW_MS ? started.keys : null;
      started = null;
      // Shift belongs to the character for `?`, but is a modifier of its own for a letter.
      if (event.ctrlKey || event.metaKey || event.altKey || (event.shiftKey && isLetter(event.key))) return { state: "none" };

      const key = event.key.toLowerCase();
      const startsSequence = (keys: string) => shortcuts.some((shortcut) => shortcut.startsWith(`${keys} `));
      const keys = previous ? `${previous} ${key}` : key;
      if (shortcuts.includes(keys) && !startsSequence(keys)) return { state: "match", shortcut: keys };
      const pending = [keys, key].find(startsSequence);
      if (!pending) return { state: "none" };
      started = { keys: pending, at };
      return { state: "pending" };
    },
  };
}

const INPUTS_WITHOUT_TEXT = new Set(["button", "checkbox", "color", "file", "image", "radio", "range", "reset", "submit"]);
const TEXT_ROLES = new Set(["textbox", "searchbox", "spinbutton", "listbox", "option"]);

/** Whether letters belong to this element: a text field, or a list that jumps to what is typed. */
export function acceptsTyping(element: Pick<HTMLElement, "tagName" | "isContentEditable" | "getAttribute">): boolean {
  const tag = element.tagName.toUpperCase();
  if (tag === "INPUT") return !INPUTS_WITHOUT_TEXT.has(element.getAttribute("type")?.toLowerCase() ?? "text");
  return tag === "TEXTAREA" || tag === "SELECT" || element.isContentEditable
    || TEXT_ROLES.has(element.getAttribute("role") ?? "")
    || element.getAttribute("data-slot") === "select-trigger";
}
