export type DiffKind = "same" | "added" | "removed" | "changed";

export interface DiffSegment {
  text: string;
  /** The words that differ inside a changed line or value. */
  changed: boolean;
}

export interface DiffLine {
  number: number;
  segments: DiffSegment[];
}

export interface DiffRow {
  kind: DiffKind;
  before: DiffLine | null;
  after: DiffLine | null;
}

export interface LineDiff {
  /** Empty when `replaced`. */
  rows: DiffRow[];
  /** A changed line counts once as added and once as removed. */
  added: number;
  removed: number;
  /** The texts differ in too many lines to compare: treat one as replaced by the other. */
  replaced: boolean;
}

/** `null` and `undefined` mean that the record does not have the field. */
export type DiffRecord = Readonly<Record<string, string | number | boolean | null | undefined>>;

export interface FieldRow {
  name: string;
  kind: DiffKind;
  /** The value is secret: both sides are null and only `kind` is known. */
  masked: boolean;
  before: DiffSegment[] | null;
  after: DiffSegment[] | null;
}

export interface FieldDiff {
  rows: FieldRow[];
  added: number;
  removed: number;
}

export interface DiffSection {
  start: number;
  end: number;
  folded: boolean;
}

/** Lines of both sides left after the common start and end; the comparison takes at most its square / 4 steps. */
export const DIFF_LINE_LIMIT = 4_000;
/** Characters of both sides together. */
export const DIFF_CHARACTER_LIMIT = 2_000_000;
/** Words of both sides of one line, counted like the lines. */
const WORD_LIMIT = 400;

/** The longest common subsequence as index pairs, or null beyond `limit`. */
function matchingPairs(before: readonly string[], after: readonly string[], limit: number): [number, number][] | null {
  let start = 0;
  while (start < before.length && start < after.length && before[start] === after[start]) start += 1;
  let tail = 0;
  while (tail < before.length - start && tail < after.length - start
    && before[before.length - 1 - tail] === after[after.length - 1 - tail]) tail += 1;
  const rows = before.length - start - tail;
  const columns = after.length - start - tail;
  if (rows + columns > limit) return null;

  const ids = new Map<string, number>();
  const identify = (text: string) => {
    const id = ids.get(text) ?? ids.size;
    ids.set(text, id);
    return id;
  };
  const left = before.slice(start, start + rows).map(identify);
  const right = after.slice(start, start + columns).map(identify);
  const width = columns + 1;
  const lengths = new Uint16Array((rows + 1) * width);
  for (let row = rows - 1; row >= 0; row -= 1) {
    for (let column = columns - 1; column >= 0; column -= 1) {
      lengths[row * width + column] = left[row] === right[column]
        ? lengths[(row + 1) * width + column + 1] + 1
        : Math.max(lengths[(row + 1) * width + column], lengths[row * width + column + 1]);
    }
  }

  const pairs: [number, number][] = [];
  for (let index = 0; index < start; index += 1) pairs.push([index, index]);
  let row = 0;
  let column = 0;
  while (row < rows && column < columns) {
    if (left[row] === right[column]) {
      pairs.push([start + row, start + column]);
      row += 1;
      column += 1;
    } else if (lengths[(row + 1) * width + column] >= lengths[row * width + column + 1]) row += 1;
    else column += 1;
  }
  for (let index = tail; index > 0; index -= 1) pairs.push([before.length - index, after.length - index]);
  return pairs;
}

/** CRLF and LF end a line alike; the end of the last line is not a line of its own. */
function splitLines(text: string): string[] {
  const lines = text.split(/\r?\n/);
  if (lines.at(-1) === "") lines.pop();
  return lines;
}

const splitWords = (text: string): string[] => text.match(/[\p{L}\p{M}\p{N}_]+|\s+|[^\p{L}\p{M}\p{N}_\s]/gu) ?? [];
const plain = (text: string): DiffSegment[] => [{ text, changed: false }];

function markWords(words: readonly string[], matched: ReadonlySet<number>): DiffSegment[] {
  const segments: DiffSegment[] = [];
  words.forEach((word, index) => {
    const changed = !matched.has(index);
    const last = segments.at(-1);
    if (last?.changed === changed) last.text += word;
    else segments.push({ text: word, changed });
  });
  return segments;
}

/** Marks the differing words, unless the two texts share too little for marks to help. */
function compareWords(before: string, after: string): { before: DiffSegment[]; after: DiffSegment[] } {
  const left = splitWords(before);
  const right = splitWords(after);
  const pairs = matchingPairs(left, right, WORD_LIMIT);
  const shared = pairs?.reduce((length, [index]) => length + left[index].trim().length, 0) ?? 0;
  if (!pairs || shared * 3 < Math.max(before.trim().length, after.trim().length)) {
    return { before: plain(before), after: plain(after) };
  }
  return {
    before: markWords(left, new Set(pairs.map(([index]) => index))),
    after: markWords(right, new Set(pairs.map(([, index]) => index))),
  };
}

export function diffLines(before: string, after: string): LineDiff {
  const left = splitLines(before);
  const right = splitLines(after);
  const pairs = before.length + after.length > DIFF_CHARACTER_LIMIT ? null : matchingPairs(left, right, DIFF_LINE_LIMIT);
  if (!pairs) return { rows: [], added: right.length, removed: left.length, replaced: true };

  const rows: DiffRow[] = [];
  let leftIndex = 0;
  let rightIndex = 0;
  const addDifferences = (leftEnd: number, rightEnd: number) => {
    while (leftIndex < leftEnd || rightIndex < rightEnd) {
      const removed = leftIndex < leftEnd ? left[leftIndex] : null;
      const added = rightIndex < rightEnd ? right[rightIndex] : null;
      const words = removed !== null && added !== null ? compareWords(removed, added) : null;
      rows.push({
        kind: words ? "changed" : removed !== null ? "removed" : "added",
        before: removed === null ? null : { number: leftIndex + 1, segments: words?.before ?? plain(removed) },
        after: added === null ? null : { number: rightIndex + 1, segments: words?.after ?? plain(added) },
      });
      if (removed !== null) leftIndex += 1;
      if (added !== null) rightIndex += 1;
    }
  };
  for (const [leftMatch, rightMatch] of pairs) {
    addDifferences(leftMatch, rightMatch);
    const segments = plain(left[leftMatch]);
    rows.push({ kind: "same", before: { number: leftMatch + 1, segments }, after: { number: rightMatch + 1, segments } });
    leftIndex = leftMatch + 1;
    rightIndex = rightMatch + 1;
  }
  addDifferences(left.length, right.length);
  return { rows, added: right.length - pairs.length, removed: left.length - pairs.length, replaced: false };
}

/** Fields keep the order of `before`, then the new ones follow. A field named in `masked` never puts its value in the result. */
export function diffFields(before: DiffRecord, after: DiffRecord, masked: readonly string[] = []): FieldDiff {
  const read = (record: DiffRecord, name: string) => {
    const value = Object.hasOwn(record, name) ? record[name] : null;
    return value === null || value === undefined ? null : String(value);
  };
  const rows: FieldRow[] = [];
  for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
    const left = read(before, name);
    const right = read(after, name);
    if (left === null && right === null) continue;
    const kind: DiffKind = left === right ? "same" : left === null ? "added" : right === null ? "removed" : "changed";
    if (masked.includes(name)) {
      rows.push({ name, kind, masked: true, before: null, after: null });
      continue;
    }
    const words = left !== null && right !== null && left !== right ? compareWords(left, right) : null;
    rows.push({
      name,
      kind,
      masked: false,
      before: left === null ? null : words?.before ?? plain(left),
      after: right === null ? null : words?.after ?? plain(right),
    });
  }
  return {
    rows,
    added: rows.filter(({ kind }) => kind === "added" || kind === "changed").length,
    removed: rows.filter(({ kind }) => kind === "removed" || kind === "changed").length,
  };
}

/** Splits rows into shown and folded parts, keeping `context` unchanged rows beside each difference. */
export function foldUnchanged(rows: readonly { kind: DiffKind }[], context: number): DiffSection[] {
  const sections: DiffSection[] = [];
  let start = 0;
  while (start < rows.length) {
    const same = rows[start].kind === "same";
    let end = start + 1;
    while (end < rows.length && (rows[end].kind === "same") === same) end += 1;
    const foldStart = start === 0 ? start : start + context;
    const foldEnd = end === rows.length ? end : end - context;
    // Folding a single row would save no space.
    if (same && foldEnd - foldStart > 1) {
      sections.push({ start, end: foldStart, folded: false }, { start: foldStart, end: foldEnd, folded: true }, { start: foldEnd, end, folded: false });
    } else sections.push({ start, end, folded: false });
    start = end;
  }
  return sections.filter(section => section.end > section.start);
}
