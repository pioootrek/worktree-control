"use client";

import { Ban, CircleAlert, CircleCheck, Clock3, LoaderCircle } from "lucide-react";
import { Fragment, type MouseEvent, type ReactNode } from "react";

import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { formatAge } from "@/components/view-state";
import type { ConfiguredSnapshot } from "@/features/configuration/configuration-model";
import { useRowKeys } from "@/features/projects/worktree-row-keys";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import { codeState, runPlace, testDuration, type TestResult, type TestResultKind } from "./test-results-model";

export type TestRow = TestResult<ConfiguredSnapshot>;

const OUTCOMES = {
  queued: [Clock3, "text-muted-foreground"], running: [LoaderCircle, "text-foreground"], passed: [CircleCheck, "text-success-foreground"],
  failed: [CircleAlert, "text-destructive"], timed_out: [CircleAlert, "text-destructive"], interrupted: [CircleAlert, "text-destructive"],
  cancelled: [Ban, "text-muted-foreground"],
} as const satisfies Record<TestResultKind, readonly unknown[]>;

export function RunOutcome({ result, className }: { result: TestResultKind; className?: string }) {
  const { t } = useI18n();
  const [Icon, colour] = OUTCOMES[result];
  return (
    <span data-test-outcome={result} className={cn("inline-flex items-center gap-1.5 font-medium", colour, className)}>
      <Icon aria-hidden className={cn("size-[1.15em] shrink-0", result === "running" && "animate-spin motion-reduce:animate-none")} />{t(`testPhase.${result}`)}
    </span>
  );
}

/** Whether the run saw the code as it is now, and why that is not known. */
export function RunCode({ row }: { row: TestRow }) {
  const { t } = useI18n();
  const state = codeState(row);
  // Local changes are the state itself, not its cause.
  const cause = state === "older" ? undefined : row.reasons.find(reason => reason !== "current_dirty");
  return (
    <span data-code-state={state}>
      <span className={state === "current" ? "text-success-foreground" : state === "pending" || state === "unknown" ? undefined : "text-warning-foreground"}>{t(`testView.source.${state}`)}</span>
      {cause && <> · {t(`testView.reason.${cause}`)}</>}
    </span>
  );
}

/** Below this width a run is a wrapped line: its name and stop first, the other cells after them. */
const CELL = "order-2 p-0 text-xs text-muted-foreground @4xl:table-cell @4xl:px-2 @4xl:py-1.5";

/** One line per run. `group` tells the same run apart in two lists; the whole line opens it. */
export function RunTable({ rows, group, aggregate, now, onOpen, stopFor, below }: {
  rows: readonly TestRow[];
  group: "active" | "latest" | "history";
  aggregate: boolean;
  now: number;
  onOpen: (row: TestRow, event: MouseEvent<HTMLButtonElement>) => void;
  stopFor: (row: TestRow) => ReactNode;
  /** What stands under one run's line, such as the end of a failed run's output. */
  below?: (row: TestRow) => ReactNode;
}) {
  const { t, locale } = useI18n();
  const head = (key: TranslationKey, className?: string) => <TableHead className={cn("h-8 text-xs font-normal text-muted-foreground", className)}>{t(key)}</TableHead>;
  const columns = aggregate ? 8 : 7;
  const onKeyDown = useRowKeys("[data-detail-identity]");
  return (
    <div className="@container min-w-0" onKeyDown={onKeyDown}>
      <div className="overflow-hidden rounded-lg border">
        <Table className="block @4xl:table @4xl:table-fixed">
          <TableHeader className="hidden @4xl:table-header-group">
            <TableRow className="hover:bg-transparent">
              {head("tests.preset")}{aggregate && head("aggregate.project")}{head("copy.name.branch")}
              {/* One line for the longest outcome in either language where there is room; it wraps where there is not. */}
              {head("testView.outcome", "w-32 @6xl:w-40")}{head("testView.currentCode", "w-52")}{head("testView.duration", "w-20 text-right")}{head("testView.date", "w-32")}
              <TableHead className="w-24"><span className="sr-only">{t("row.actions")}</span></TableHead>
            </TableRow>
          </TableHeader>
          <TableBody className="block @4xl:table-row-group">
            {rows.map(row => {
              const { project } = row.snapshot;
              const place = runPlace(row);
              const extra = below?.(row);
              const stop = stopFor(row);
              return (
                <Fragment key={row.run.runId}>
                  <TableRow data-test-result={row.run.runId} className={cn("relative flex flex-wrap items-center gap-x-3 gap-y-0.5 px-3 py-2 @4xl:table-row", extra && "border-b-0")}>
                    <TableCell className={cn("p-0 @4xl:table-cell @4xl:px-2 @4xl:py-1.5", stop ? "min-w-0 flex-1" : "basis-full")}>
                      <button type="button" data-detail-identity={JSON.stringify([group, project.id, row.run.runId])} title={`${row.run.presetId}\n${row.run.worktreePath}`}
                        aria-label={t("testView.detailsFor", { name: row.presetName, branch: place })} onClick={event => onOpen(row, event)}
                        className="block min-h-6 max-w-full truncate text-left font-medium outline-none after:absolute after:inset-0 focus-visible:after:ring-2 focus-visible:after:ring-ring focus-visible:after:ring-inset">
                        {row.presetName}
                      </button>
                    </TableCell>
                    {aggregate && <TableCell className={cn(CELL, "max-w-full truncate")}>{project.name}</TableCell>}
                    <TableCell className={cn(CELL, "max-w-full truncate font-mono")}>{place}</TableCell>
                    <TableCell className={cn(CELL, "whitespace-normal")}><RunOutcome result={row.result} /></TableCell>
                    <TableCell className={cn(CELL, "whitespace-normal")}><RunCode row={row} /></TableCell>
                    <TableCell className={cn(CELL, "font-mono tabular-nums @4xl:text-right")}>{testDuration(row.run, now)}</TableCell>
                    <TableCell className={CELL}><time dateTime={row.run.queuedAt}>{formatAge(locale, Date.parse(row.run.queuedAt), now)}</time></TableCell>
                    {/* Above the line's own button, which covers the whole line. */}
                    <TableCell className={cn("relative z-10 order-1 p-0 text-right @4xl:table-cell @4xl:px-2 @4xl:py-1", !stop && "hidden")}>{stop}</TableCell>
                  </TableRow>
                  {extra && (
                    <TableRow className="block hover:bg-transparent @4xl:table-row">
                      <TableCell colSpan={columns} className="block px-3 pt-0 pb-3 whitespace-normal @4xl:table-cell">{extra}</TableCell>
                    </TableRow>
                  )}
                </Fragment>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
