"use client";

import { AlertTriangle, LoaderCircle, RefreshCw, RotateCcw } from "lucide-react";
import { useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Value } from "@/components/value";
import { formatAge } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import { enqueueTest, type EnqueueControls } from "./enqueue-test";
import { RunCode, RunOutcome, type TestRow } from "./run-table";
import { runPlace, testDuration, type FreshnessReason } from "./test-results-model";
import { TestRunLiveDetail } from "./test-run-detail";
import type { TestRunSession } from "./test-run-session";

/** Reasons that another read of the worktrees may settle. */
const REREAD: readonly FreshnessReason[] = ["discovery_missing", "discovery_loading", "discovery_unavailable", "status_error", "current_dirty"];

/** One run: its outcome and its output first, then what can be done, whether it answers for the current code, its live status and the values to carry on. */
export function RunSheet({ row, listed, now, session, administer, mayCancel, mayReadOutput, runAgain, onDiscover, onChanged }: {
  row: TestRow;
  /** False once the run left the list: `row` is its last sight of it. */
  listed: boolean;
  now: number;
  session: TestRunSession | null;
  administer: boolean;
  mayCancel: boolean;
  mayReadOutput: boolean;
  /** Null when the session may not run tests or the worktree is gone. */
  runAgain: RunAgainProps | null;
  onDiscover: (registrationIds: readonly string[]) => void;
  onChanged: () => void;
}) {
  const { t, locale } = useI18n();
  const { run, snapshot: { project, discovery }, worktree } = row;
  const queuedAt = new Date(run.queuedAt);
  const sourceAtRun = t(row.sourceAtRun === "not_started" ? "testView.notStarted" : row.sourceAtRun === "unfinished" ? "testView.sourceUnfinished" : `testSource.${row.sourceAtRun}`);
  return <>
    <SheetHeader className="pr-12">
      <SheetTitle className="break-all">{row.presetName}</SheetTitle>
      <SheetDescription className="break-all">{project.name} · {runPlace(row)}</SheetDescription>
    </SheetHeader>
    <div className="space-y-5 px-4 pb-6">
      <p className="flex flex-wrap items-baseline gap-x-3 gap-y-1 text-sm">
        <RunOutcome result={row.result} className="text-base" />
        {listed ? null : <Badge variant="outline">{t("testView.leftList")}</Badge>}
        {run.exitCode !== null ? <span className="text-muted-foreground">{t("tests.exitCode", { code: run.exitCode })}</span> : null}
        <span className="font-mono text-muted-foreground tabular-nums">{testDuration(run, now)}</span>
        <time dateTime={run.queuedAt} title={queuedAt.toLocaleString(locale)} className="text-muted-foreground">{formatAge(locale, queuedAt.getTime(), now)}</time>
      </p>
      {/* Keyed by run: status and output of another run never show here; a new session reads them again. */}
      <TestRunLiveDetail key={run.runId} session={session} entry={run} listed={listed} administer={administer} mayCancel={mayCancel} mayReadOutput={mayReadOutput} onChanged={onChanged}
        unsuccessful={!row.active && row.result !== "passed"}
        actions={runAgain ? <RunAgain {...runAgain} /> : undefined}
        source={<div className="space-y-2 text-sm">
          <p data-test-source-now><span className="text-muted-foreground">{t("testView.currentCode")}: </span><RunCode row={row} /></p>
          <p data-test-source-at-run><span className="text-muted-foreground">{t("testView.atRun")}: </span>{sourceAtRun}</p>
          {row.reasons.length ? <details data-test-source-reasons>
            <summary className="min-h-6 cursor-pointer text-muted-foreground">{t("testView.whyOutdated")}</summary>
            <ul className="mt-1 list-disc space-y-1 pl-5 text-muted-foreground">{row.reasons.map(reason => <li key={reason}>{t(`testView.reasonDetail.${reason}`)}</li>)}</ul>
          </details> : null}
          {row.reasons.some(reason => REREAD.includes(reason)) ? (
            <Button variant="outline" size="sm" disabled={discovery.loading} onClick={() => onDiscover([project.id])}><RefreshCw aria-hidden />{t("discovery.refresh")}</Button>
          ) : null}
        </div>}
        details={<div className="space-y-2">
          {worktree?.head ? <Value kind="commit" label={t("testView.currentRevision")} value={worktree.head} /> : null}
          <p className="text-xs"><span className="text-muted-foreground">{t("testView.date")}: </span>{queuedAt.toLocaleString(locale)}</p>
          {run.sourceReasonCodes.length ? <p className="font-mono text-xs break-all">{run.sourceReasonCodes.join(", ")}</p> : null}
        </div>} />
      <div className="grid gap-3 border-t pt-4 sm:grid-cols-2" data-test-run-values>
        <Value kind="id" label={t("tests.runId")} value={run.runId} />
        <Value kind="id" label={t("tests.preset")} value={run.presetId} />
        {run.sourceIdentity.head ? <Value kind="commit" label={t("testView.observedRevision")} value={run.sourceIdentity.head} /> : null}
        <Value kind="path" label={t("testView.worktree")} value={run.worktreePath} />
      </div>
    </div>
  </>;
}

export interface RunAgainProps {
  row: TestRow;
  enqueue: EnqueueControls;
  mappingVersion: number | null;
  onQueued: () => void;
}

/** A new run of the same preset in the same worktree, under the same rules as the run dialog. */
function RunAgain({ row: { run, snapshot }, enqueue, mappingVersion, onQueued }: RunAgainProps) {
  const { t } = useI18n();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Set before the first await: a second click before the re-render sends nothing. */
  const sending = useRef(false);
  const start = async () => {
    if (sending.current) return;
    sending.current = true;
    setPending(true);
    setError(null);
    const failure = await enqueueTest(enqueue, { registrationId: snapshot.project.id, worktreePath: run.worktreePath, presetId: run.presetId, mappingVersion }, t);
    sending.current = false;
    setPending(false);
    if (failure === null) onQueued();
    else setError(failure);
  };
  return <>
    <Button aria-busy={pending} disabled={!enqueue.session} onClick={() => void start()}>
      {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <RotateCcw aria-hidden />}{t("tests.runAgain")}
    </Button>
    {error ? <Alert variant="destructive" role="alert" data-test-run-again-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{error}</AlertDescription></Alert> : null}
  </>;
}
