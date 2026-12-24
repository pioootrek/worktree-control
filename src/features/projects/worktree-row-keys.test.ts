import { describe, expect, it } from "vitest";

import { ACTION_KEYS, COPY_KEYS, rowStep } from "./worktree-row-keys";

describe("worktree row keys", () => {
  it("moves with the arrows and with j and k, and stays inside the list", () => {
    expect(rowStep("ArrowDown", 0, 3, true)).toBe(1);
    expect(rowStep("j", 2, 3, true)).toBe(2);
    expect(rowStep("ArrowUp", 2, 3, true)).toBe(1);
    expect(rowStep("k", 0, 3, true)).toBe(0);
    expect(rowStep("Home", 2, 3, true)).toBe(0);
    expect(rowStep("End", 0, 3, true)).toBe(2);
    expect(rowStep("Enter", 0, 3, true)).toBeNull();
    expect(rowStep("ArrowDown", 0, 0, true)).toBeNull();
  });

  it("keeps the arrows when the letters are not the list's", () => {
    expect(rowStep("j", 0, 3, false)).toBeNull();
    expect(rowStep("k", 1, 3, false)).toBeNull();
    expect(rowStep("ArrowDown", 0, 3, false)).toBe(1);
  });

  it("gives every letter one meaning; start and switch are never offered together", () => {
    const letters = [...new Set(Object.values(ACTION_KEYS)), ...Object.values(COPY_KEYS), "g", "j", "k"];
    expect(new Set(letters).size).toBe(letters.length);
  });
});
