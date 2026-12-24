import { describe, expect, it } from "vitest";

import { nextRow } from "./list-keyboard";

describe("nextRow", () => {
  it("moves one row at a time and stops at both ends", () => {
    expect(nextRow("ArrowDown", 0, -1, 3)).toBe(1);
    expect(nextRow("ArrowDown", 2, -1, 3)).toBe(2);
    expect(nextRow("ArrowUp", 2, -1, 3)).toBe(1);
    expect(nextRow("ArrowUp", 0, -1, 3)).toBe(0);
  });

  it("starts at the open row, or at the first one", () => {
    expect(nextRow("ArrowDown", -1, 2, 3)).toBe(2);
    expect(nextRow("ArrowUp", -1, -1, 3)).toBe(0);
  });

  it("jumps to the ends and leaves other keys and empty lists alone", () => {
    expect(nextRow("Home", 2, -1, 3)).toBe(0);
    expect(nextRow("End", 0, -1, 3)).toBe(2);
    expect(nextRow("Enter", 0, -1, 3)).toBeNull();
    expect(nextRow("ArrowDown", -1, -1, 0)).toBeNull();
  });
});
