"use client";

import { useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, CircleCheck, FileText, LoaderCircle, RefreshCw, ShieldAlert, Square } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ConfirmDialog } from "@/features/projects/confirm-dialog";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { TEST_RUN_LOGS_MAX_LIMIT } from "@/shared/contracts/test-run-operations";
import type { TestRunFullStatus, TestRunResult, TestRunStatus } from "@/shared/contracts/test-run-results";
import { activeRun, type TestRunEntry } from "./test-activity";
import { adminStopText } from "./test-run-model";
import { TestRunFailure, testRunFailureMessage, type TestRunSession } from "./test-run-session";

type Loaded<T> = { state: "idle" } | { state: "loading" } | { state: "loaded"; value: T } | { state: "failed"; message: string };
type StopOutcome = { outcome: TestRunResult<"test_run.admin_stop">["outcome"]; text: TranslationKey };

/**
 * How long an administrative stop waits for the run's cleanup. The controller extends its 10 s request deadline by
 * this wait, so the answer arrives well inside it; a stop still in progress then is answered as pending.
 */
const ADMIN_STOP_WAIT_MS = 10_000;
const ADMIN_STOP_REASON_MIN = 3;
const ADMIN_STOP_REASON_MAX = 200;
const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/;

/**
 * The live part of one run's detail (D3-7): its safe status from `test_run.read`, read when the detail opens and again
 * on request, and its output from `test_run.logs`, read only when the user asks for it. Status and output are separate
 * reads with separate failures: status never carries output, and output never decides the status shown. A
 * cancellation is `test_run.cancel` of this session: only the session that enqueued the run may cancel it, and the run
 * stays active until its cleanup is confirmed, so the status is read again after it, and again when the owner's list
 * shows the run in another phase. With `administer` (`runtime:administer`) an active run can also be stopped as an
 * administrator, `test_run.admin_stop`, whichever session queued it: a reason and a confirmation first, then the
 * answered outcome (confirmed, pending or unresolved) in fixed text. Everything belongs to the session that read it: a
 * replaced or ended session's status, output, refusals and stop answers are dropped at once, and a refusal of access
 * to the run drops its output too. A switch of language changes the texts only: nothing is read again and nothing
 * loaded is dropped.
 */
export function TestRunLiveDetail(props: TestRunLiveDetailProps) {
  // Mounted per session: nothing read, typed or still in flight under an earlier one reaches the next.
  const owner = props.session?.owner ?? null;
  const [scope, setScope] = useState({ owner, id: 0 });
  if (scope.owner !== owner) setScope({ owner, id: scope.id + 1 });
  return <SessionRunDetail key={scope.id} {...props} />;
}

interface TestRunLiveDetailProps {
  session: TestRunSession | null;
  entry: Pick<TestRunEntry, "runId" | "phase">;
  /** False once the run left the owner's list, which shows only the newest and the active runs: `entry` is its last sight of it. */
  listed?: boolean;
  /** The viewer holds `runtime:administer` for the run's project; the controller still decides. */
  administer?: boolean;
  /** The run may have changed through this detail (a cancellation), or its access was refused: the owner reads its runs again. */
  onChanged?: () => void;
}

function SessionRunDetail({ session, entry, listed = true, administer = false, onChanged }: TestRunLiveDetailProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<Loaded<TestRunFullStatus>>({ state: "idle" });
  const [logs, setLogs] = useState<Loaded<{ lines: string[]; truncated: boolean }>>({ state: "idle" });
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const statusRequest = useRef<AbortController | null>(null);
  const logsRequest = useRef<AbortController | null>(null);
  const outputRef = useRef<HTMLPreElement | null>(null);
  /** Set before the first await: a second click before the re-render sends nothing. */
  const cancelPending = useRef(false);
  const [stopOpen, setStopOpen] = useState(false);
  const [stopReason, setStopReason] = useState("");
  const [stopping, setStopping] = useState(false);
  const [stopOutcome, setStopOutcome] = useState<StopOutcome | null>(null);
  const [stopError, setStopError] = useState<string | null>(null);
  const stopPending = useRef(false);
  const stopOutcomeRef = useRef<HTMLDivElement | null>(null);
  const stopOpenRef = useRef<HTMLButtonElement | null>(null);
  /** The stop confirmed from the dialog now open was answered: closing it keeps the focus the answer took. */
  const answeredSinceOpen = useRef(false);
  const reasonId = useId();
  // The texts and the owner's callback are read when an answer arrives, so neither starts a read.
  const latest = useRef({ t, onChanged });
  useEffect(() => { latest.current = { t, onChanged }; }, [t, onChanged]);
  /** False once the detail closed or its session was replaced: a later answer neither reads nor reports. */
  const mounted = useRef(false);
  useEffect(() => { mounted.current = true; return () => { mounted.current = false; }; }, []);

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
      setStatus(value.view === "full" ? { state: "loaded", value } : { state: "failed", message: latest.current.t("tests.status.failed") });
    } catch (cause) {
      if (controller.signal.aborted) return;
      setStatus({ state: "failed", message: testRunFailureMessage(cause, latest.current.t("tests.status.failed")) });
      if (cause instanceof TestRunFailure && cause.read === "access") {
        // The run is no longer readable: neither is its output, and the owner's list is read again.
        logsRequest.current?.abort();
        setLogs({ state: "idle" });
        latest.current.onChanged?.();
      }
    }
  }, [entry.runId, session]);

  const readLogs = useCallback(async () => {
    if (!session) return;
    logsRequest.current?.abort();
    const controller = new AbortController();
    logsRequest.current = controller;
    setLogs({ state: "loading" });
    try {
      const value = await session.read("test_run.logs", { runId: entry.runId, limit: TEST_RUN_LOGS_MAX_LIMIT }, controller.signal);
      if (controller.signal.aborted) return;
      setLogs({ state: "loaded", value: { lines: [...value.lines], truncated: value.truncated } });
    } catch (cause) {
      if (!controller.signal.aborted) setLogs({ state: "failed", message: testRunFailureMessage(cause, latest.current.t("tests.output.failed")) });
    }
  }, [entry.runId, session]);

  useEffect(() => {
    // Read when the detail opens, for a new session, and when the owner's list shows another phase or drops the run.
    const timer = setTimeout(() => void readStatus(), 0);
    return () => { clearTimeout(timer); statusRequest.current?.abort(); };
  }, [readStatus, entry.phase, listed]);
  // An output request belongs to its session and run.
  useEffect(() => () => logsRequest.current?.abort(), [entry.runId]);

  useEffect(() => {
    if (logs.state === "loaded") outputRef.current?.focus({ preventScroll: false });
  }, [logs.state]);
  // A confirmed stop ends the run and removes the control that had focus: the answer takes it.
  useEffect(() => {
    if (stopOutcome) stopOutcomeRef.current?.focus({ preventScroll: false });
  }, [stopOutcome]);

  const shown = status.state === "loaded" ? status.value : null;
  const active = shown ? activeRun(shown) : activeRun(entry);
  const cancel = async () => {
    if (!session || cancelPending.current) return;
    cancelPending.current = true;
    setCancelling(true);
    setCancelError(null);
    try {
      await session.write("test_run.cancel", { runId: entry.runId }, t("tests.cancelRequested"));
      if (!mounted.current) return;
      latest.current.onChanged?.();
      await readStatus();
    } catch (cause) {
      if (!mounted.current) return;
      setCancelError(testRunFailureMessage(cause, latest.current.t("projectManage.failure.failed")));
      await readStatus();
    } finally {
      cancelPending.current = false;
      setCancelling(false);
    }
  };

  const reason = stopReason.trim();
  /** As the contract bounds it: a pasted control character or line separator is refused before anything is sent. */
  const reasonValid = reason.length >= ADMIN_STOP_REASON_MIN && !CONTROL.test(reason);
  const adminStop = async () => {
    if (!session || stopPending.current || !reasonValid) return;
    stopPending.current = true;
    setStopping(true);
    setStopOutcome(null);
    setStopError(null);
    // A refused cancellation no longer describes the run once an administrator stops it.
    setCancelError(null);
    try {
      // The same reason repeats an attempt whose outcome is unknown under its key; another reason is a new request.
      const result = await session.write("test_run.admin_stop", { runId: entry.runId, reason, waitMs: ADMIN_STOP_WAIT_MS },
        answer => latest.current.t(adminStopText(answer)));
      if (!mounted.current) return;
      answeredSinceOpen.current = true;
      setStopOutcome({ outcome: result.outcome, text: adminStopText(result) });
      setStopReason("");
      latest.current.onChanged?.();
      await readStatus();
    } catch (cause) {
      if (!mounted.current) return;
      setStopError(testRunFailureMessage(cause, latest.current.t("projectManage.failure.failed")));
      await readStatus();
    } finally {
      stopPending.current = false;
      setStopping(false);
    }
  };

  return <div className="space-y-4" data-test-run-live>
    <div className="space-y-2" aria-live="polite" aria-busy={status.state === "loading"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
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
        {shown.exitCode !== null ? <><dt className="text-muted-foreground">{t("tests.status.exit")}</dt><dd className="font-mono">{shown.exitCode}</dd></> : null}
        {shown.signal ? <><dt className="text-muted-foreground">{t("tests.status.signal")}</dt><dd className="break-all font-mono">{shown.signal}</dd></> : null}
        {shown.errorCode ? <><dt className="text-muted-foreground">{t("tests.status.error")}</dt><dd>{t("tests.status.testError")}</dd></> : null}
        <dt className="text-muted-foreground">{t("tests.status.cleanup")}</dt><dd>{t(shown.releaseSafe ? "tests.status.releaseSafe" : "tests.status.releasePending")}</dd>
        {shown.source.queuedHead ? <><dt className="text-muted-foreground">{t("testView.queuedRevision")}</dt><dd className="break-all font-mono text-xs">{shown.source.queuedHead}</dd></> : null}
        {shown.source.preflightHead ? <><dt className="text-muted-foreground">{t("testView.preflightRevision")}</dt><dd className="break-all font-mono text-xs">{shown.source.preflightHead}</dd></> : null}
        {shown.source.finishHead && shown.source.finishHead !== shown.source.preflightHead ? <><dt className="text-muted-foreground">{t("testView.finishRevision")}</dt><dd className="break-all font-mono text-xs">{shown.source.finishHead}</dd></> : null}
      </dl> : null}
    </div>
    {active ? <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button variant="outline" disabled={!session || cancelling} onClick={() => void cancel()}>
          {cancelling ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <Square aria-hidden />}{t("tests.cancel")}
        </Button>
        {/* Never disabled while it stops: the confirmation returns focus here when it closes. */}
        {administer ? <Button variant="destructive" aria-busy={stopping} disabled={!session} ref={stopOpenRef} data-test-admin-stop-open
          onClick={() => { if (!stopPending.current) { answeredSinceOpen.current = false; setStopOpen(true); } }}>
          {stopping ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <ShieldAlert aria-hidden />}{t("tests.adminStop.action")}
        </Button> : null}
      </div>
      <p className="text-xs text-muted-foreground">{t("tests.cancelHint")}</p>
      {administer ? <p className="text-xs text-muted-foreground">{t("tests.adminStop.hint")}</p> : null}
    </div> : null}
    {/* A refusal stays visible after the re-read, also when it found the run ended. */}
    {cancelError ? <Alert variant="destructive" role="alert" data-test-cancel-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{cancelError}</AlertDescription></Alert> : null}
    {/* The answer stays after the re-read: a confirmed stop ends the run and with it the controls above. */}
    {stopOutcome ? <Alert variant={stopOutcome.outcome === "confirmed" ? "success" : stopOutcome.outcome === "pending" ? "warning" : "destructive"}
      ref={stopOutcomeRef} tabIndex={-1} role={stopOutcome.outcome === "unresolved" ? "alert" : "status"} data-test-admin-stop={stopOutcome.outcome}>
      {stopOutcome.outcome === "confirmed" ? <CircleCheck aria-hidden /> : <AlertTriangle aria-hidden />}
      <AlertDescription className="break-words">{t(stopOutcome.text)}</AlertDescription>
    </Alert> : null}
    {stopError ? <Alert variant="destructive" role="alert" data-test-admin-stop-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{stopError}</AlertDescription></Alert> : null}
    {/* The dialog has no trigger of its own, so the focus returns to the control here. An answer that arrived before the
        confirmation finished closing keeps it: the control may be gone. */}
    {administer ? <ConfirmDialog open={stopOpen} onOpenChange={setStopOpen} title={t("tests.adminStop.action")}
      description={t("tests.adminStop.confirm", { seconds: ADMIN_STOP_WAIT_MS / 1000 })} confirmLabel={t("tests.adminStop.action")}
      disabled={!session || stopping || !reasonValid} onConfirm={() => void adminStop()}
      onCloseAutoFocus={event => { event.preventDefault(); ((answeredSinceOpen.current && stopOutcomeRef.current) || stopOpenRef.current)?.focus(); }}>
      <div className="space-y-2">
        <Label htmlFor={reasonId}>{t("tests.adminStop.reason")}</Label>
        <Input id={reasonId} value={stopReason} maxLength={ADMIN_STOP_REASON_MAX} autoComplete="off" aria-describedby={`${reasonId}-hint`}
          data-test-admin-stop-reason onChange={event => setStopReason(event.target.value)} />
        <p id={`${reasonId}-hint`} className="text-xs text-muted-foreground">{t("tests.adminStop.reasonHint")}</p>
      </div>
    </ConfirmDialog> : null}
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("tests.output.title")}</h4>
        <Button variant="outline" size="sm" aria-busy={logs.state === "loading"} onClick={() => { if (logs.state !== "loading") void readLogs(); }} disabled={!session}>
          {logs.state === "loading" ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <FileText aria-hidden />}
          {t(logs.state === "loaded" ? "tests.output.reload" : "tests.output.load")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("tests.output.hint", { limit: TEST_RUN_LOGS_MAX_LIMIT })}</p>
      {logs.state === "failed" ? <Alert variant="destructive" data-test-output-error><AlertTriangle aria-hidden /><AlertDescription>{logs.message}</AlertDescription></Alert> : null}
      {logs.state === "loaded" && logs.value.truncated ? <p className="text-xs text-warning-foreground" data-test-output-truncated>{t("tests.output.truncated")}</p> : null}
      {logs.state === "loaded" ? <pre ref={outputRef} tabIndex={0} role="region" aria-label={t("tests.output.title")} data-test-output
        className="max-h-96 scroll-mt-4 overflow-auto whitespace-pre-wrap break-all rounded-md bg-muted p-3 font-mono text-xs focus-visible:outline-2 focus-visible:outline-primary">{logs.value.lines.join("\n") || "—"}</pre> : null}
    </div>
  </div>;
}
