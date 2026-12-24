import { describe, expect, it } from "vitest";

import { DIFF_CHARACTER_LIMIT, DIFF_LINE_LIMIT, diffFields, diffLines, foldUnchanged, type DiffRow, type DiffSegment } from "./diff";

const text = (segments: DiffSegment[] | undefined) => segments?.map(segment => segment.text).join("");
const marked = (segments: DiffSegment[] | null | undefined) => segments?.filter(segment => segment.changed).map(segment => segment.text);
const outline = (rows: DiffRow[]) => rows.map(row => [row.kind, row.before?.number ?? null, row.after?.number ?? null]);
const numbered = (count: number, prefix: string) => Array.from({ length: count }, (_, index) => `${prefix}${index}`).join("\n");

describe("diffLines", () => {
  it("finds nothing between two empty texts", () => {
    expect(diffLines("", "")).toEqual({ rows: [], added: 0, removed: 0, replaced: false });
  });

  it("numbers equal texts on both sides", () => {
    const diff = diffLines("a\nb", "a\nb");
    expect(outline(diff.rows)).toEqual([["same", 1, 1], ["same", 2, 2]]);
    expect(diff).toMatchObject({ added: 0, removed: 0, replaced: false });
  });

  it("shows a whole side as added or removed when the other is empty", () => {
    expect(outline(diffLines("", "a\nb\n").rows)).toEqual([["added", null, 1], ["added", null, 2]]);
    expect(outline(diffLines("a\n\nb", "").rows)).toEqual([["removed", 1, null], ["removed", 2, null], ["removed", 3, null]]);
  });

  it("reads CRLF and a missing last line end as the same lines", () => {
    const diff = diffLines("a\r\nb\r\n", "a\nb");
    expect(diff.rows.map(row => row.kind)).toEqual(["same", "same"]);
    expect(diff.rows.map(row => text(row.before?.segments))).toEqual(["a", "b"]);
  });

  it("keeps the common lines around an insertion, a removal and a change", () => {
    const diff = diffLines("one\ntwo\nthree\nport 3000", "zero\none\nthree\nport 3001");
    expect(outline(diff.rows)).toEqual([
      ["added", null, 1], ["same", 1, 2], ["removed", 2, null], ["same", 3, 3], ["changed", 4, 4],
    ]);
    expect(diff).toMatchObject({ added: 2, removed: 2 });
  });

  it("marks only the differing words of a changed line and keeps its text whole", () => {
    const [row] = diffLines("host: old-name, port: 3000", "host: nowa-żółta-name, port: 3000").rows;
    expect(marked(row.before?.segments)).toEqual(["old"]);
    expect(marked(row.after?.segments)).toEqual(["nowa-żółta"]);
    expect(text(row.before?.segments)).toBe("host: old-name, port: 3000");
    expect(text(row.after?.segments)).toBe("host: nowa-żółta-name, port: 3000");
  });

  it("marks no words when the two lines share almost nothing", () => {
    const [row] = diffLines("alpha beta gamma", "completely different words").rows;
    expect(row.kind).toBe("changed");
    expect(marked(row.before?.segments)).toEqual([]);
    expect(marked(row.after?.segments)).toEqual([]);
  });

  it("answers replaced beyond the line limit and compares up to it", () => {
    const half = DIFF_LINE_LIMIT / 2;
    expect(diffLines(numbered(half, "a"), numbered(half, "b"))).toMatchObject({ added: half, removed: half, replaced: false });
    expect(diffLines(numbered(half, "a"), numbered(half + 1, "b"))).toEqual({ rows: [], added: half + 1, removed: half, replaced: true });
  });

  it("does not count the common start and end against the line limit", () => {
    const common = numbered(DIFF_LINE_LIMIT, "same");
    expect(diffLines(`${common}\nold\n${common}`, `${common}\nnew\n${common}`)).toMatchObject({ added: 1, removed: 1, replaced: false });
  });

  it("answers replaced beyond the character limit", () => {
    expect(diffLines("a".repeat(DIFF_CHARACTER_LIMIT), "b")).toEqual({ rows: [], added: 1, removed: 1, replaced: true });
  });
});

describe("diffFields", () => {
  it("tells added, removed, changed and unchanged fields apart", () => {
    const diff = diffFields(
      { host: "localhost", port: 3000, command: "pnpm dev", label: null },
      { host: "localhost", port: 3001, command: undefined, label: "", lan: true },
    );
    expect(diff.rows.map(({ name, kind }) => [name, kind])).toEqual([
      ["host", "same"], ["port", "changed"], ["command", "removed"], ["label", "added"], ["lan", "added"],
    ]);
    expect(diff.rows[3]).toMatchObject({ before: null, after: [{ text: "", changed: false }] });
    expect(diff).toMatchObject({ added: 3, removed: 2 });
  });

  it("leaves out a field that neither side has", () => {
    expect(diffFields({ a: null }, { a: undefined }).rows).toEqual([]);
  });

  it("does not read a name of the object prototype as a value", () => {
    expect(diffFields({}, { constructor: "x" }).rows).toMatchObject([{ name: "constructor", kind: "added", before: null }]);
  });

  it("tells that a masked field changed and never its value", () => {
    const diff = diffFields({ TOKEN: "old-secret", KEY: "kept-secret" }, { TOKEN: "new-secret", KEY: "kept-secret" }, ["TOKEN", "KEY"]);
    expect(diff.rows).toEqual([
      { name: "TOKEN", kind: "changed", masked: true, before: null, after: null },
      { name: "KEY", kind: "same", masked: true, before: null, after: null },
    ]);
    expect(JSON.stringify(diff)).not.toContain("secret");
  });
});

describe("foldUnchanged", () => {
  const rows = (pattern: string) => [...pattern].map(letter => ({ kind: letter === "." ? "same" as const : "changed" as const }));

  it("keeps the context beside a difference and folds the rest", () => {
    expect(foldUnchanged(rows(".....x......x...."), 2)).toEqual([
      { start: 0, end: 3, folded: true },
      { start: 3, end: 5, folded: false },
      { start: 5, end: 6, folded: false },
      { start: 6, end: 8, folded: false },
      { start: 8, end: 10, folded: true },
      { start: 10, end: 12, folded: false },
      { start: 12, end: 13, folded: false },
      { start: 13, end: 15, folded: false },
      { start: 15, end: 17, folded: true },
    ]);
  });

  it("does not fold a single row or a run shorter than its context", () => {
    expect(foldUnchanged(rows("...x...x"), 2)).toEqual([
      { start: 0, end: 3, folded: false },
      { start: 3, end: 4, folded: false },
      { start: 4, end: 7, folded: false },
      { start: 7, end: 8, folded: false },
    ]);
  });

  it("covers every row once without context", () => {
    expect(foldUnchanged(rows("..x"), 0)).toEqual([{ start: 0, end: 2, folded: true }, { start: 2, end: 3, folded: false }]);
  });
});
