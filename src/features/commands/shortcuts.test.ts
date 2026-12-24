import { describe, expect, it } from "vitest";

import { overlayOpen } from "./focus-return";
import { acceptsTyping, createShortcutSequence, isPaletteKey } from "./shortcuts";

const press = (key: string, modifiers: Partial<Record<"ctrlKey" | "metaKey" | "altKey" | "shiftKey", boolean>> = {}) =>
  ({ key, ctrlKey: false, metaKey: false, altKey: false, shiftKey: false, ...modifiers });
const shortcuts = ["g w", "g t", "s", "w", "?"];

describe("shortcut sequence", () => {
  it("matches single keys and sequences of two", () => {
    const sequence = createShortcutSequence();
    expect(sequence.press(press("s"), shortcuts, 0)).toEqual({ state: "match", shortcut: "s" });
    expect(sequence.press(press("g"), shortcuts, 10)).toEqual({ state: "pending" });
    expect(sequence.press(press("w"), shortcuts, 1_010)).toEqual({ state: "match", shortcut: "g w" });
    expect(sequence.press(press("w"), shortcuts, 1_020)).toEqual({ state: "match", shortcut: "w" });
  });

  it("forgets the first key after a second", () => {
    const sequence = createShortcutSequence();
    sequence.press(press("g"), shortcuts, 0);
    expect(sequence.press(press("t"), shortcuts, 1_001)).toEqual({ state: "none" });
  });

  it("does not run a single-key shortcut that ends an unknown sequence", () => {
    const sequence = createShortcutSequence();
    sequence.press(press("g"), shortcuts, 0);
    expect(sequence.press(press("s"), shortcuts, 100)).toEqual({ state: "none" });
    expect(sequence.press(press("s"), shortcuts, 200)).toEqual({ state: "match", shortcut: "s" });
  });

  it("starts again when the first key is pressed twice, and after a reset", () => {
    const sequence = createShortcutSequence();
    sequence.press(press("g"), shortcuts, 0);
    expect(sequence.press(press("g"), shortcuts, 100)).toEqual({ state: "pending" });
    expect(sequence.press(press("t"), shortcuts, 200)).toEqual({ state: "match", shortcut: "g t" });
    sequence.press(press("g"), shortcuts, 300);
    sequence.reset();
    expect(sequence.press(press("t"), shortcuts, 400)).toEqual({ state: "none" });
  });

  it("ignores other modifiers, but takes Shift as part of a character", () => {
    const sequence = createShortcutSequence();
    for (const modifier of ["ctrlKey", "metaKey", "altKey", "shiftKey"] as const) {
      expect(sequence.press(press("s", { [modifier]: true }), shortcuts, 0)).toEqual({ state: "none" });
    }
    expect(sequence.press(press("?", { shiftKey: true }), shortcuts, 0)).toEqual({ state: "match", shortcut: "?" });
    // Caps Lock without Shift.
    expect(sequence.press(press("S"), shortcuts, 0)).toEqual({ state: "match", shortcut: "s" });
  });
});

describe("palette key", () => {
  it("is Ctrl+K, and Command+K on Apple platforms", () => {
    expect(isPaletteKey(press("k", { ctrlKey: true }), false)).toBe(true);
    expect(isPaletteKey(press("k", { metaKey: true }), false)).toBe(false);
    expect(isPaletteKey(press("k", { metaKey: true }), true)).toBe(true);
    expect(isPaletteKey(press("k", { ctrlKey: true }), true)).toBe(false);
    expect(isPaletteKey(press("K", { ctrlKey: true, shiftKey: true }), false)).toBe(false);
    expect(isPaletteKey(press("k"), false)).toBe(false);
  });
});

describe("shortcut guards", () => {
  const element = (tagName: string, attributes: Record<string, string> = {}, isContentEditable = false) =>
    ({ tagName, isContentEditable, getAttribute: (name: string) => attributes[name] ?? null });

  it("leaves letters to text fields and to lists that jump to what is typed", () => {
    expect(acceptsTyping(element("INPUT"))).toBe(true);
    expect(acceptsTyping(element("INPUT", { type: "search" }))).toBe(true);
    expect(acceptsTyping(element("TEXTAREA"))).toBe(true);
    expect(acceptsTyping(element("SELECT"))).toBe(true);
    expect(acceptsTyping(element("DIV", {}, true))).toBe(true);
    expect(acceptsTyping(element("DIV", { role: "textbox" }))).toBe(true);
    expect(acceptsTyping(element("BUTTON", { role: "combobox", "data-slot": "select-trigger" }))).toBe(true);
  });

  it("allows shortcuts on buttons, checkboxes and a closed combobox", () => {
    expect(acceptsTyping(element("BODY"))).toBe(false);
    expect(acceptsTyping(element("BUTTON"))).toBe(false);
    expect(acceptsTyping(element("INPUT", { type: "checkbox" }))).toBe(false);
    expect(acceptsTyping(element("BUTTON", { role: "combobox", "data-slot": "combobox-trigger" }))).toBe(false);
  });

  it("sees dialogs, menus and select lists", () => {
    const page = (present: string) => ({
      querySelector: (selector: string) => (selector.includes(present) ? {} : null),
    }) as unknown as ParentNode;
    for (const overlay of ['[role="dialog"]', '[role="alertdialog"]', '[role="menu"]', '[data-slot="select-content"]']) {
      expect(overlayOpen(page(overlay))).toBe(true);
    }
    expect(overlayOpen(page('[role="tooltip"]'))).toBe(false);
  });
});
