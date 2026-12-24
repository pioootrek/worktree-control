import { cleanLogText } from "@/features/logs/log-text";

const PROBLEM = /\b(?:errors?|exceptions?|fail(?:ed|ures?|ing)?|fatal|panic(?:ked)?|not ok)\b|[✗✘✖×]/i;
const ERROR_NAME = /[A-Za-z](?:Error|Exception)\b/;
/** A summary that counts no failures, such as "0 failed" or "fail: 0", is not a problem. */
const NO_PROBLEM = /\b(?:0|no) (?:errors?|fail(?:ed|ures?|ing)?)\b|\b(?:errors?|fail(?:ed|ures?)?):? 0(?![\d.])/gi;
const RULE = /^[\s\p{P}\p{S}]*$/u;
/** What a package manager adds after the script's own output. */
const EPILOGUE = /^\s*(?:ELIFECYCLE\b|ERR_PNPM_|npm (?:ERR!|error)|error Command failed)/;

export const isErrorLine = (line: string): boolean => ERROR_NAME.test(line) || PROBLEM.test(line.replace(NO_PROBLEM, ""));

/** Up to `count` lines that say why a run failed: from its last error line on, or the end of the output without one. */
export function lastMeaningfulLines(lines: readonly string[], count: number): string[] {
  const kept = lines.map(line => cleanLogText(line).trimEnd()).filter(line => !RULE.test(line) && !EPILOGUE.test(line));
  const problem = kept.findLastIndex(isErrorLine);
  const tail = Math.max(0, kept.length - count);
  const start = problem < 0 ? tail : Math.min(problem, tail);
  return kept.slice(start, start + count);
}
