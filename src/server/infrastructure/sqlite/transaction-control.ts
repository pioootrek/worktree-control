/**
 * Lexical classification of SQL text for the fence's transaction owner. It
 * never decides what a statement writes: it only names the transaction
 * control a statement performs, so the owner can interpret the transaction
 * state it observes before and after the statement. Identifiers, string and
 * blob literals and comments are skipped as SQLite tokenises them.
 */

/** The control a single statement may perform; `null` for every other statement, including `ROLLBACK TO`. */
export type TransactionControl = "begin" | "commit" | "rollback" | null;

const CONTROL_KEYWORDS = new Set(["BEGIN", "COMMIT", "END", "ROLLBACK", "SAVEPOINT", "RELEASE"]);

type Token = { kind: "word"; value: string } | { kind: "semicolon" } | { kind: "other" };

/** SQLite's tokens, reduced to words (upper-cased), semicolons and everything else. Unterminated literals and comments end the text. */
function* tokens(source: string): Generator<Token> {
  let index = 0;
  const length = source.length;
  while (index < length) {
    const character = source[index]!;
    if (/\s/.test(character)) { index++; continue; }
    if (character === "-" && source[index + 1] === "-") {
      const end = source.indexOf("\n", index + 2);
      index = end < 0 ? length : end + 1;
      continue;
    }
    if (character === "/" && source[index + 1] === "*") {
      const end = source.indexOf("*/", index + 2);
      index = end < 0 ? length : end + 2;
      continue;
    }
    if (character === "'" || character === "\"" || character === "`") {
      // A doubled quote inside the literal is the quote itself.
      let end = index + 1;
      for (;;) {
        const next = source.indexOf(character, end);
        if (next < 0) { end = length; break; }
        if (source[next + 1] === character) { end = next + 2; continue; }
        end = next + 1;
        break;
      }
      index = end;
      yield { kind: "other" };
      continue;
    }
    if (character === "[") {
      const end = source.indexOf("]", index + 1);
      index = end < 0 ? length : end + 1;
      yield { kind: "other" };
      continue;
    }
    if (character === ";") { index++; yield { kind: "semicolon" }; continue; }
    if (/[A-Za-z_\u0080-￿]/.test(character)) {
      let end = index + 1;
      while (end < length && /[A-Za-z0-9_$\u0080-￿]/.test(source[end]!)) end++;
      yield { kind: "word", value: source.slice(index, end).toUpperCase() };
      index = end;
      continue;
    }
    index++;
    yield { kind: "other" };
  }
}

/** The leading keywords of each statement of `source`, at most three per statement. */
function statementHeads(source: string): string[][] {
  const heads: string[][] = [];
  let head: string[] = [];
  let trigger = false;
  let previous: Token | null = null;
  const finish = () => { if (head.length) heads.push(head); head = []; trigger = false; };
  for (const token of tokens(source)) {
    if (token.kind === "semicolon") {
      // Inside CREATE TRIGGER ... BEGIN ... END a semicolon ends a body
      // statement, not the trigger: the trigger ends at `END ;`. Ending it at
      // an earlier `END ;` (as of a CASE expression) only makes the remainder
      // read as further statements, which are then classified too.
      if (!trigger || (previous?.kind === "word" && previous.value === "END")) finish();
    } else if (token.kind === "word" && head.length < 3) {
      head.push(token.value);
      if (head[0] === "CREATE" && (head[1] === "TRIGGER" || (head[2] === "TRIGGER" && (head[1] === "TEMP" || head[1] === "TEMPORARY")))) trigger = true;
    } else if (head.length === 0 && token.kind === "other") {
      head.push("");
    }
    previous = token;
  }
  finish();
  return heads;
}

function control(head: readonly string[]): TransactionControl {
  switch (head[0]) {
    case "BEGIN": case "SAVEPOINT": return "begin";
    case "COMMIT": case "END": case "RELEASE": return "commit";
    case "ROLLBACK": return head[1] === "TO" || (head[1] === "TRANSACTION" && head[2] === "TO") ? null : "rollback";
    default: return null;
  }
}

/** The control of one prepared statement (better-sqlite3 prepares exactly one). */
export function statementControl(source: string): TransactionControl {
  return control(statementHeads(source)[0] ?? []);
}

/**
 * True when any statement of a batch (`exec`) is transaction control. The
 * owner cannot observe a COMMIT or BEGIN inside one native call, so a batch
 * that could end or start a transaction is refused before it runs.
 */
export function batchHasTransactionControl(source: string): boolean {
  return statementHeads(source).some(head => CONTROL_KEYWORDS.has(head[0] ?? ""));
}

/** A savepoint statement: the action and its savepoint name, ASCII case-folded as SQLite compares names; `null` when the name cannot be read. */
export interface SavepointStatement { readonly action: "savepoint" | "release" | "rollback_to"; readonly name: string | null }

/**
 * The single identifier of `SAVEPOINT name`, `RELEASE [SAVEPOINT] name` and
 * `ROLLBACK [TRANSACTION] TO [SAVEPOINT] name` (with an optional trailing
 * semicolon), or `null` for every other statement. Only these exact forms
 * yield a name: anything else (comments between the words, a second
 * statement, an unterminated quote) yields `name: null`, which the owner
 * refuses wherever it needs the name. SQLite matches savepoint names with an
 * ASCII-only case-insensitive comparison, so the name is folded the same way.
 */
export function savepointStatement(source: string): SavepointStatement | null {
  const head = statementHeads(source)[0] ?? [];
  const action = head[0] === "SAVEPOINT" ? "savepoint" : head[0] === "RELEASE" ? "release"
    : head[0] === "ROLLBACK" && control(head) === null ? "rollback_to" : null;
  if (!action) return null;
  const words = simpleWords(source);
  if (!words) return { action, name: null };
  const keywords = words.slice(0, -1).map(word => word.keyword);
  const forms: Record<typeof action, string[][]> = {
    savepoint: [["SAVEPOINT"]],
    release: [["RELEASE"], ["RELEASE", "SAVEPOINT"]],
    rollback_to: [["ROLLBACK", "TO"], ["ROLLBACK", "TRANSACTION", "TO"], ["ROLLBACK", "TO", "SAVEPOINT"], ["ROLLBACK", "TRANSACTION", "TO", "SAVEPOINT"]],
  };
  const name = words[words.length - 1];
  if (!name || !forms[action].some(form => form.length === keywords.length && form.every((word, index) => word === keywords[index]))) return { action, name: null };
  return { action, name: name.value.replace(/[a-z]/g, letter => letter.toUpperCase()) };
}

/** The words of one statement made of bare or quoted identifiers only, with an optional final semicolon; `null` otherwise. */
function simpleWords(source: string): Array<{ keyword: string | null; value: string }> | null {
  const words: Array<{ keyword: string | null; value: string }> = [];
  let index = 0, ended = false;
  const length = source.length;
  while (index < length) {
    const character = source[index]!;
    if (/\s/.test(character)) { index++; continue; }
    if (ended) return null;
    if (character === ";") { ended = true; index++; continue; }
    if (character === "\"" || character === "`" || character === "[") {
      const close = character === "[" ? "]" : character;
      let value = "", end = index + 1;
      for (;;) {
        const next = source.indexOf(close, end);
        if (next < 0) return null;
        if (close !== "]" && source[next + 1] === close) { value += source.slice(end, next + 1); end = next + 2; continue; }
        value += source.slice(end, next);
        end = next + 1;
        break;
      }
      words.push({ keyword: null, value });
      index = end;
      continue;
    }
    if (/[A-Za-z_\u0080-\uffff]/.test(character)) {
      let end = index + 1;
      while (end < length && /[A-Za-z0-9_$\u0080-\uffff]/.test(source[end]!)) end++;
      const value = source.slice(index, end);
      words.push({ keyword: value.toUpperCase(), value });
      index = end;
      continue;
    }
    return null;
  }
  return words.length > 5 ? null : words;
}
