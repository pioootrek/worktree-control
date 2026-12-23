"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { AlertTriangle, FileText, LoaderCircle, RefreshCw, Square } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { TEST_RUN_LOGS_MAX_LIMIT } from "@/shared/contracts/test-run-operations";
import type { TestRunFullStatus, TestRunStatus } from "@/shared/contracts/test-run-results";
import { activeRun, type TestRunEntry } from "./test-activity";
import { testRunFailureMessage, type TestRunSession } from "./test-run-session";

type Loaded<T> = { state: "idle" } | { state: "loading" } | { state: "loaded"; value: T } | { state: "failed"; message: string };

/**
 * The live part of one run's detail (D3-7): its safe status from `test_run.read`, read when the detail opens and again
 * on request, and its output from `test_run.logs`, read only when the user asks for it. Status and output are separate
 * reads with separate failures: status never carries output, and output never decides the status shown. A
 * cancellation is `test_run.cancel` of this session: only the session that enqueued the run may cancel it, and the run
 * stays active until its cleanup is confirmed, so the status is read again after it. Everything belongs to the session
 * that read it: a replaced session's answers are dropped.
 */
export function TestRunLiveDetail({ session, entry, onChanged }: {
  session: TestRunSession | null;
  entry: Pick<TestRunEntry, "runId" | "phase">;
  /** The run may have changed through this detail (a cancellation): the owner reads its runs again. */
  onChanged?: () => void;
}) {
  const { t } = useI18n();
  const [status, setStatus] = useState<Loaded<TestRunFullStatus>>({ state: "idle" });
  const [logs, setLogs] = useState<Loaded<string[]>>({ state: "idle" });
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const statusRequest = useRef<AbortController | null>(null);
  const logsRequest = useRef<AbortController | null>(null);
  const outputRef = useRef<HTMLPreElement | null>(null);
  const owner = session?.owner;

  const readStatus = useCallback(async () => {
    if (!session) return;
    statusRequest.current?.abort();
    const controller = new AbortController();
    statusRequest.current = controller;
    setStatus({ state: "loading" });
    try {
      const value: TestRunStatus = await session.read("test_run.read", { runId: entry.runId }, controller.signal);
      if (controller.signal.aborted) return;
      // A full read always answers in the full view; a compact one is never asked for here.
      setStatus(value.view === "full" ? { state: "loaded", value } : { state: "failed", message: t("tests.status.failed") });
    } catch (cause) {
      if (!controller.signal.aborted) setStatus({ state: "failed", message: testRunFailureMessage(cause, t("tests.status.failed")) });
    }
  }, [entry.runId, session, t]);

  const readLogs = useCallback(async () => {
    if (!session) return;
    logsRequest.current?.abort();
    const controller = new AbortController();
    logsRequest.current = controller;
    setLogs({ state: "loading" });
    try {
      const value = await session.read("test_run.logs", { runId: entry.runId, limit: TEST_RUN_LOGS_MAX_LIMIT }, controller.signal);
      if (controller.signal.aborted) return;
      setLogs({ state: "loaded", value: [...value.lines] });
    } catch (cause) {
      if (!controller.signal.aborted) setLogs({ state: "failed", message: testRunFailureMessage(cause, t("tests.output.failed")) });
    }
  }, [entry.runId, session, t]);

  useEffect(() => {
    // A new run or session starts from nothing; the previous answers are never shown for it.
    const timer = setTimeout(() => { setLogs({ state: "idle" }); setCancelError(null); void readStatus(); }, 0);
    return () => { clearTimeout(timer); statusRequest.current?.abort(); logsRequest.current?.abort(); };
  }, [owner, readStatus]);

  useEffect(() => {
    if (logs.state === "loaded") outputRef.current?.focus({ preventScroll: false });
  }, [logs.state]);

  const shown = status.state === "loaded" ? status.value : null;
  const active = shown ? activeRun(shown) : activeRun(entry);
  const cancel = async () => {
    if (!session || cancelling) return;
    setCancelling(true);
    setCancelError(null);
    try {
      await session.write("test_run.cancel", { runId: entry.runId }, t("tests.cancelRequested"));
      onChanged?.();
      await readStatus();
    } catch (cause) {
      setCancelError(testRunFailureMessage(cause, t("projectManage.failure.failed")));
      await readStatus();
    } finally {
      setCancelling(false);
    }
  };

  return <div className="space-y-4" data-test-run-live>
    <div className="space-y-2" aria-live="polite" aria-busy={status.state === "loading"}>
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("tests.status.title")}</h4>
        {/* Never disabled while it reads: the sheet focuses it on opening, and a disabled control would drop that focus. */}
        <Button variant="ghost" size="sm" aria-busy={status.state === "loading"} onClick={() => { if (status.state !== "loading") void readStatus(); }} disabled={!session}>
          {status.state === "loading" ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <RefreshCw aria-hidden />}{t("tests.status.refresh")}
        </Button>
      </div>
      {status.state === "failed" ? <Alert variant="destructive" data-test-status-error><AlertTriangle aria-hidden /><AlertDescription>{status.message}</AlertDescription></Alert> : null}
      {shown ? <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1 text-sm" data-test-run-status>
        <dt className="text-muted-foreground">{t("testView.rawPhase")}</dt><dd><Badge variant="outline">{t(`testPhase.${shown.phase}`)}</Badge></dd>
        {shown.queuePosition !== null ? <><dt className="text-muted-foreground">{t("tests.status.position")}</dt><dd>{shown.queuePosition}</dd></> : null}
        {shown.exitCode !== null ? <><dt className="text-muted-foreground">{t("tests.status.exit")}</dt><dd className="font-mono">{shown.exitCode}{shown.signal ? ` · ${shown.signal}` : ""}</dd></> : null}
        {shown.errorCode ? <><dt className="text-muted-foreground">{t("tests.status.error")}</dt><dd>{t("tests.status.testError")}</dd></> : null}
        <dt className="text-muted-foreground">{t("tests.status.cleanup")}</dt><dd>{t(shown.releaseSafe ? "tests.status.releaseSafe" : "tests.status.releasePending")}</dd>
        {shown.source.queuedHead ? <><dt className="text-muted-foreground">{t("testView.queuedRevision")}</dt><dd className="break-all font-mono text-xs">{shown.source.queuedHead}</dd></> : null}
        {shown.source.preflightHead ? <><dt className="text-muted-foreground">{t("testView.preflightRevision")}</dt><dd className="break-all font-mono text-xs">{shown.source.preflightHead}</dd></> : null}
        {shown.source.finishHead && shown.source.finishHead !== shown.source.preflightHead ? <><dt className="text-muted-foreground">{t("testView.finishRevision")}</dt><dd className="break-all font-mono text-xs">{shown.source.finishHead}</dd></> : null}
      </dl> : null}
    </div>
    {active ? <div className="space-y-2">
      <Button variant="outline" disabled={!session || cancelling} onClick={() => void cancel()}>
        {cancelling ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <Square aria-hidden />}{t("tests.cancel")}
      </Button>
      <p className="text-xs text-muted-foreground">{t("tests.cancelHint")}</p>
    </div> : null}
    {/* A refusal stays visible after the re-read, also when it found the run ended. */}
    {cancelError ? <Alert variant="destructive" role="alert" data-test-cancel-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{cancelError}</AlertDescription></Alert> : null}
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("tests.output.title")}</h4>
        <Button variant="outline" size="sm" aria-busy={logs.state === "loading"} onClick={() => { if (logs.state !== "loading") void readLogs(); }} disabled={!session}>
          {logs.state === "loading" ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <FileText aria-hidden />}
          {t(logs.state === "loaded" ? "tests.output.reload" : "tests.output.load")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("tests.output.hint", { limit: TEST_RUN_LOGS_MAX_LIMIT })}</p>
      {logs.state === "failed" ? <Alert variant="destructive" data-test-output-error><AlertTriangle aria-hidden /><AlertDescription>{logs.message}</AlertDescription></Alert> : null}
      {logs.state === "loaded" ? <pre ref={outputRef} tabIndex={0} role="region" aria-label={t("tests.output.title")} data-test-output
        className="max-h-96 scroll-mt-4 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs focus-visible:outline-2 focus-visible:outline-primary">{logs.value.join("\n") || "—"}</pre> : null}
    </div>
  </div>;
}
