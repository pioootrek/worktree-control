"use client";

import { ChevronDown, ChevronUp } from "lucide-react";
import { type KeyboardEvent, useEffect, useRef, useState } from "react";

import { CopyButton } from "@/components/copy-button";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { cleanLogText, logMatches, type LogMatch } from "@/features/logs/log-text";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { isErrorLine, lastMeaningfulLines } from "./test-output";
import type { TestRunSession } from "./test-run-session";

/** A run's output: it opens at its end, marks error lines and can be searched and copied. */
export function RunOutput({ lines: raw, takeFocus }: {
  lines: readonly string[];
  /** The user asked for it, so it takes the focus; output that came by itself leaves the focus where it is. */
  takeFocus: boolean;
}) {
  const { t } = useI18n();
  const [query, setQuery] = useState("");
  const [hit, setHit] = useState(0);
  const region = useRef<HTMLPreElement>(null);
  const lines = raw.map(cleanLogText);
  const search = query.trim();
  const { matches } = logMatches(lines, search);
  const byLine = new Map<number, (LogMatch & { index: number })[]>();
  matches.forEach((match, index) => byLine.set(match.line, [...(byLine.get(match.line) ?? []), { ...match, index }]));

  useEffect(() => {
    const element = region.current;
    if (!element) return;
    element.scrollTop = element.scrollHeight;
    if (takeFocus) element.focus();
  }, [raw, takeFocus]);
  useEffect(() => {
    const element = region.current;
    const mark = element?.querySelector('[data-current-hit="true"]');
    if (element && mark) element.scrollTop += mark.getBoundingClientRect().top - element.getBoundingClientRect().top - element.clientHeight / 2;
  }, [search, hit]);

  const move = (delta: number) => { if (matches.length) setHit((hit + delta + matches.length) % matches.length); };
  const onKeyDown = (event: KeyboardEvent) => {
    if (event.key !== "Enter") return;
    event.preventDefault();
    move(event.shiftKey ? -1 : 1);
  };

  return (
    <div className="overflow-hidden rounded-lg border">
      <div className="flex items-center gap-1 border-b p-1">
        <Input type="search" value={query} aria-label={t("tests.output.search")} placeholder={t("tests.output.search")} className="h-7 min-w-0 flex-1 border-0 shadow-none dark:bg-transparent"
          onChange={event => { setQuery(event.target.value); setHit(0); }} onKeyDown={onKeyDown} />
        <span role="status" className="px-1 font-mono text-xs text-muted-foreground tabular-nums">{search ? `${matches.length ? hit + 1 : 0}/${matches.length}` : ""}</span>
        <Button variant="ghost" size="icon-xs" aria-label={t("tests.output.previous")} disabled={!matches.length} onClick={() => move(-1)}><ChevronUp aria-hidden /></Button>
        <Button variant="ghost" size="icon-xs" aria-label={t("tests.output.next")} disabled={!matches.length} onClick={() => move(1)}><ChevronDown aria-hidden /></Button>
        <CopyButton value={lines.join("\n")} label={t("tests.output.copy")} />
      </div>
      <pre ref={region} tabIndex={0} role="region" aria-label={t("tests.output.title")} data-test-output
        className="max-h-[min(24rem,45dvh)] scroll-mt-4 overflow-auto bg-muted/40 p-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary">
        {lines.length ? lines.map((line, index) => (
          <span key={index} data-error-line={isErrorLine(line) || undefined} className={cn(isErrorLine(line) && "font-semibold text-destructive")}>
            <Marked line={line} matches={byLine.get(index) ?? []} current={hit} />{index < lines.length - 1 ? "\n" : ""}
          </span>
        )) : t("tests.output.empty")}
      </pre>
    </div>
  );
}

function Marked({ line, matches, current }: { line: string; matches: readonly (LogMatch & { index: number })[]; current: number }) {
  return <>
    {matches.map((match, position) => (
      <span key={match.start}>
        {line.slice(position ? matches[position - 1].end : 0, match.start)}
        <mark data-current-hit={match.index === current} className={match.index === current ? "bg-primary text-primary-foreground" : "bg-warning text-warning-foreground"}>{line.slice(match.start, match.end)}</mark>
      </span>
    ))}
    {line.slice(matches.at(-1)?.end ?? 0)}
  </>;
}

/** Enough of the end to reach the error above a stack trace. */
const EXCERPT_LIMIT = 80;
const EXCERPT_LINES = 5;

/** Why a listed run failed, without opening it. What one session read is never shown under another. */
export function FailureExcerpt({ session, runId }: { session: TestRunSession; runId: string }) {
  const { t } = useI18n();
  const [read, setRead] = useState<{ session: TestRunSession; lines: string[] | null } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    const finish = (lines: string[] | null) => { if (!controller.signal.aborted) setRead({ session, lines }); };
    session.read("test_run.logs", { runId, limit: EXCERPT_LIMIT }, controller.signal)
      .then(({ lines }) => finish(lastMeaningfulLines(lines, EXCERPT_LINES)), () => finish(null));
    return () => controller.abort();
  }, [runId, session]);
  const shown = read?.session === session ? read : null;
  if (!shown?.lines?.length) {
    return <p data-test-excerpt className="text-xs text-muted-foreground">{t(!shown ? "tests.output.loading" : shown.lines ? "tests.output.empty" : "tests.output.failed")}</p>;
  }
  return (
    <pre data-test-excerpt className="border-l-2 border-destructive/50 pl-3 font-mono text-xs leading-5 break-all whitespace-pre-wrap text-muted-foreground">
      {shown.lines.map((line, index) => <span key={index} className={cn("block", isErrorLine(line) && "text-destructive")}>{line}</span>)}
    </pre>
  );
}
