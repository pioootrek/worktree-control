"use client";

import { type ReactNode, useCallback, useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, CircleCheck, FileText, LoaderCircle, RefreshCw, ShieldAlert, Square } from "lucide-react";
import { Value } from "@/components/value";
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
import { RunOutput } from "./run-output";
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
 * on request, and its output from `test_run.logs`. The output of a run that had ended without success when the detail
 * opened is read with it, once; of any other run only when the user asks. No event reads it again. A right to the
 * output that goes takes the output along, and one that returns reads it once more. Status and output are separate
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
  /** False when the session may not cancel this project's runs (`tests:run`): the control is absent. */
  mayCancel?: boolean;
  /** False when the session may not read their output (`logs:read`): nothing is offered to load. */
  mayReadOutput?: boolean;
  /** The run ended and did not pass: its output is what the detail was opened for. Only its value on opening counts. */
  unsuccessful?: boolean;
  /** The run may have changed through this detail (a cancellation), or its access was refused: the owner reads its runs again. */
  onChanged?: () => void;
  /** What the owner offers once the run has ended. */
  actions?: ReactNode;
  /** Whether the run answers for the current code, in the owner's words. */
  source?: ReactNode;
  /** The owner's own technical details, folded with those of the status. */
  details?: ReactNode;
}

function SessionRunDetail({ session, entry, listed = true, administer = false, mayCancel = true, mayReadOutput = true, unsuccessful = false, onChanged, actions, source, details }: TestRunLiveDetailProps) {
  const { t } = useI18n();
  const [status, setStatus] = useState<Loaded<TestRunFullStatus>>({ state: "idle" });
  const [openedUnsuccessful] = useState(unsuccessful);
  const readsOutput = openedUnsuccessful && mayReadOutput;
  /** `asked`: the user pressed the button for it. */
  const [logs, setLogs] = useState<Loaded<{ lines: string[]; truncated: boolean; asked: boolean }>>(session && readsOutput ? { state: "loading" } : { state: "idle" });
  // Output that was read goes with the right to read it: only a new read shows it again.
  if (!mayReadOutput && logs.state !== "idle") setLogs({ state: "idle" });
  const [cancelling, setCancelling] = useState(false);
  const [cancelError, setCancelError] = useState<string | null>(null);
  const statusRequest = useRef<AbortController | null>(null);
  const logsRequest = useRef<AbortController | null>(null);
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

  const readLogs = useCallback(async (asked: boolean) => {
    if (!session) return;
    logsRequest.current?.abort();
    const controller = new AbortController();
    logsRequest.current = controller;
    setLogs({ state: "loading" });
    try {
      const value = await session.read("test_run.logs", { runId: entry.runId, limit: TEST_RUN_LOGS_MAX_LIMIT }, controller.signal);
      if (controller.signal.aborted) return;
      setLogs({ state: "loaded", value: { lines: [...value.lines], truncated: value.truncated, asked } });
    } catch (cause) {
      if (!controller.signal.aborted) setLogs({ state: "failed", message: testRunFailureMessage(cause, latest.current.t("tests.output.failed")) });
    }
  }, [entry.runId, session]);

  useEffect(() => {
    // Read when the detail opens, for a new session, and when the owner's list shows another phase or drops the run.
    const timer = setTimeout(() => void readStatus(), 0);
    return () => { clearTimeout(timer); statusRequest.current?.abort(); };
  }, [readStatus, entry.phase, listed]);
  // An output request belongs to its session and run, and to the right under which it was sent.
  useEffect(() => () => logsRequest.current?.abort(), [entry.runId, mayReadOutput]);
  // The one read that nobody asks for: neither the run's next phase nor a new list starts it.
  useEffect(() => {
    if (!readsOutput) return;
    const timer = setTimeout(() => void readLogs(false), 0);
    return () => clearTimeout(timer);
  }, [readLogs, readsOutput]);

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
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("tests.output.title")}</h3>
        {/* Never disabled while it reads: the sheet focuses it on opening, and a disabled control would drop that focus. */}
        {mayReadOutput ? <Button variant="outline" size="sm" data-test-output-read aria-busy={logs.state === "loading"} onClick={() => { if (logs.state !== "loading") void readLogs(true); }} disabled={!session}>
          {logs.state === "loading" ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <FileText aria-hidden />}
          {t(logs.state === "loaded" ? "tests.output.reload" : "tests.output.load")}
        </Button> : null}
      </div>
      {mayReadOutput && logs.state === "loading" ? <p role="status" className="text-xs text-muted-foreground">{t("tests.output.loading")}</p> : null}
      {mayReadOutput && logs.state === "failed" ? <Alert variant="destructive" data-test-output-error><AlertTriangle aria-hidden /><AlertDescription>{logs.message}</AlertDescription></Alert> : null}
      {mayReadOutput && logs.state === "loaded" ? <RunOutput lines={logs.value.lines} takeFocus={logs.value.asked} /> : null}
      {mayReadOutput && logs.state === "loaded" && logs.value.truncated ? <p className="text-xs text-warning-foreground" data-test-output-truncated>{t("tests.output.truncated")}</p> : null}
      <p className="text-xs text-muted-foreground">{mayReadOutput ? t("tests.output.hint", { limit: TEST_RUN_LOGS_MAX_LIMIT }) : t("tests.output.denied", { permission: "logs:read" })}</p>
    </div>
    {!active && actions ? <div className="space-y-2">{actions}</div> : null}
    {active && (mayCancel || administer) ? <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-2">
        {mayCancel ? <Button variant="outline" disabled={!session || cancelling} onClick={() => void cancel()}>
          {cancelling ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <Square aria-hidden />}{t("tests.cancel")}
        </Button> : null}
        {/* Never disabled while it stops: the confirmation returns focus here when it closes. */}
        {administer ? <Button variant="destructive" aria-busy={stopping} disabled={!session} ref={stopOpenRef} data-test-admin-stop-open
          onClick={() => { if (!stopPending.current) { answeredSinceOpen.current = false; setStopOpen(true); } }}>
          {stopping ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <ShieldAlert aria-hidden />}{t("tests.adminStop.action")}
        </Button> : null}
      </div>
      {mayCancel ? <p className="text-xs text-muted-foreground">{t("tests.cancelHint")}</p> : null}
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
    {source}
    <div className="space-y-2" aria-live="polite" aria-busy={status.state === "loading"}>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="text-sm font-medium">{t("tests.status.title")}</h3>
        {/* Never disabled while it reads: without the right to the output the sheet focuses it on opening. */}
        <Button variant="ghost" size="sm" data-test-status-refresh aria-busy={status.state === "loading"} onClick={() => { if (status.state !== "loading") void readStatus(); }} disabled={!session}>
          {status.state === "loading" ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <RefreshCw aria-hidden />}{t("tests.status.refresh")}
        </Button>
      </div>
      {status.state === "failed" ? <Alert variant="destructive" data-test-status-error><AlertTriangle aria-hidden /><AlertDescription>{status.message}</AlertDescription></Alert> : null}
      {shown ? <dl className="flex flex-wrap gap-x-6 gap-y-1 text-sm" data-test-run-status>
        <Fact label={t("testView.rawPhase")}><Badge variant="outline">{t(`testPhase.${shown.phase}`)}</Badge></Fact>
        {shown.queuePosition !== null ? <Fact label={t("tests.status.position")}>{shown.queuePosition}</Fact> : null}
        {shown.exitCode !== null ? <Fact label={t("tests.status.exit")}><span className="font-mono">{shown.exitCode}</span></Fact> : null}
        {shown.signal ? <Fact label={t("tests.status.signal")}><span className="font-mono break-all">{shown.signal}</span></Fact> : null}
        {!active && !shown.releaseSafe ? <Fact label={t("tests.status.cleanup")}>{t("tests.status.releasePending")}</Fact> : null}
        {shown.errorCode ? <Fact label={t("tests.status.error")}>{t("tests.status.testError")}</Fact> : null}
      </dl> : null}
    </div>
    {shown || details ? <details className="space-y-3"><summary className="cursor-pointer text-sm text-muted-foreground">{t("project.technicalDetails")}</summary>
      {shown ? <div className="space-y-2" data-test-run-technical>
        <p className="text-xs"><span className="text-muted-foreground">{t("tests.status.cleanup")}: </span>{t(shown.releaseSafe ? "tests.status.releaseSafe" : "tests.status.releasePending")}</p>
        {shown.source.queuedHead ? <Value kind="commit" label={t("testView.queuedRevision")} value={shown.source.queuedHead} /> : null}
        {shown.source.preflightHead ? <Value kind="commit" label={t("testView.preflightRevision")} value={shown.source.preflightHead} /> : null}
        {shown.source.finishHead && shown.source.finishHead !== shown.source.preflightHead ? <Value kind="commit" label={t("testView.finishRevision")} value={shown.source.finishHead} /> : null}
      </div> : null}
      {details}
    </details> : null}
  </div>;
}

function Fact({ label, children }: { label: string; children: ReactNode }) {
  return <div className="flex min-w-0 items-baseline gap-2"><dt className="shrink-0 text-muted-foreground">{label}</dt><dd className="min-w-0">{children}</dd></div>;
}
