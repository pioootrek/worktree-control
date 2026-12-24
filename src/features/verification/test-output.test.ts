import { describe, expect, it } from "vitest";
import { isErrorLine, lastMeaningfulLines } from "./test-output";

describe("error lines", () => {
  it.each(["TypeError: x is not a function", "Error: boom", " FAIL  src/a.test.ts", "2 failed | 3 passed", "✖ 4 problems", "not ok 3 - adds"])("marks %s", line => {
    expect(isErrorLine(line)).toBe(true);
  });
  it.each(["Tests  12 passed", "0 errors, no failures", "# fail 0", "failed: 0", "terror", ""])("leaves %s", line => {
    expect(isErrorLine(line)).toBe(false);
  });
});

describe("the last meaningful lines of a failed run", () => {
  it("starts at the last error and drops rules, blanks and the package manager's epilogue", () => {
    const lines = ["Error: first", "ok", "──────", "\u001b[31mAssertionError: expected 1 to be 2\u001b[0m", "  at a.test.ts:3", "", "  at run", " ELIFECYCLE  Command failed with exit code 1."];
    expect(lastMeaningfulLines(lines, 3)).toEqual(["AssertionError: expected 1 to be 2", "  at a.test.ts:3", "  at run"]);
  });

  it("fills up with the lines before an error that ends the output", () => {
    expect(lastMeaningfulLines(["one", "two", "Error: end"], 2)).toEqual(["two", "Error: end"]);
  });

  it("shows the end of an output without an error, and nothing of an empty one", () => {
    expect(lastMeaningfulLines(["one", "two", "three"], 2)).toEqual(["two", "three"]);
    expect(lastMeaningfulLines(["", "----"], 5)).toEqual([]);
  });
});
