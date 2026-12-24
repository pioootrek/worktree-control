"use client";

import { useCallback, useEffect, useId, useRef, useState, type MouseEvent } from "react";
import { AlertTriangle, FlaskConical, LoaderCircle, Play, RefreshCw, Square } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { presetParts, type PresetDiscovery } from "@/features/configuration/configuration-model";
import { ConfigurationFailure, useConfigurationSession } from "@/features/configuration/use-configuration-session";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { restoreDetailFocus, type DetailReturnTarget } from "@/features/detail-return-focus";
import { concerns, useLiveChange } from "@/features/events/live-changes";
import type { ClaimedRegistrationStatus, ProjectReadCredential, RegistrationStatus, RegistrationSummary } from "@/features/projects/project-reads-client";
import type { RegistrationControls } from "@/features/projects/use-registration-actions";
import { TelemetryView } from "@/features/telemetry/telemetry-dashboard";
import { activeRun, type TestRunEntry } from "@/features/verification/test-activity";
import { TestRunLiveDetail } from "@/features/verification/test-run-detail";
import { discoveryFailureText } from "@/features/verification/test-run-model";
import { readRecentRuns } from "@/features/verification/test-run-reads";
import { TestRunFailure, testRunFailureMessage, useTestRunSession, type TestRunSession } from "@/features/verification/test-run-session";
import { executionResult, testDuration } from "@/features/verification/test-results-model";
import { ownReservation } from "@/features/verification/own-reservation";
import { useI18n } from "@/i18n/provider";
import type { ProjectPermission } from "@/shared/contracts/operations";

/** Without an event, active runs are read again at this interval while the section is shown and the page visible. */
const ACTIVE_POLL_MS = 60_000;

/**
 * The test runs of one registration on the account Projects tab (D3-7), on the account's cookie and the tab's
 * coordination session, through the same registry operations as the installation dashboard. Nothing is read before
 * the account opens the section. It then reads the newest runs of the last 30 days (`test_run.history_list`), again
 * on request, after the account's own enqueue or cancellation, when the event stream names the registration's tests and,
 * as a fallback, every 60 s while a run is active and the page is visible. A run's status (`test_run.read`) and its output (`test_run.logs`) are read in its detail, separately and
 * only there. Presets are discovered (`test_preset.list`) only on their own request.
 *
 * An enqueue is `test_run.enqueue`: no claim is acquired, and the account's exact own claim is presented only when it
 * pins the run's worktree. This tab's coordination session originates the run and alone may cancel it. `permissions`
 * is the hint from `session.describe`: without `tests:read` nothing is offered, without `tests:run` the run form is
 * not, and only `runtime:administer` offers the administrative stop of another session's run; the controller decides
 * every request. Closing the section, leaving the project or ending the session drops what
 * it read.
 */
export function AccountRegistrationTests({ registration, permissions, controls, credential, coordination, onSessionLost, nameId }: {
  registration: RegistrationStatus | RegistrationSummary;
  permissions: ReadonlySet<ProjectPermission> | null;
  controls: RegistrationControls;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  nameId: string;
}) {
  const { t } = useI18n();
  const sectionId = useId();
  const [open, setOpen] = useState(false);
  // Another credential or coordination session mounts the section anew: nothing read, typed or still in flight under
  // the earlier one reaches it.
  const [scope, setScope] = useState({ credential, coordination, id: 0 });
  if (scope.credential !== credential || scope.coordination !== coordination) setScope({ credential, coordination, id: scope.id + 1 });
  if (permissions === null) return null;
  if (!permissions.has("tests:read")) {
    return <p className="text-xs text-muted-foreground" data-registration-tests="none">{t("accountTests.denied")}</p>;
  }
  return (
    <div className="grid min-w-0 gap-3" data-registration-tests={registration.registrationId}>
      <Button variant="outline" size="sm" className="w-fit" aria-expanded={open} aria-controls={open ? sectionId : undefined}
        aria-describedby={nameId} data-tests-toggle onClick={() => setOpen(shown => !shown)}>
        <FlaskConical aria-hidden className="size-4" />{t(open ? "accountTests.hide" : "accountTests.show")}
      </Button>
      {open && <TestsSection key={scope.id} id={sectionId} registration={registration} mayRun={permissions.has("tests:run")}
        mayAdminister={permissions.has("runtime:administer")} controls={controls}
        credential={credential} coordination={coordination} onSessionLost={onSessionLost} />}
    </div>
  );
}

type Runs = { runs: readonly TestRunEntry[] | null; failure: string | null; truncated: boolean };
const NO_RUNS: Runs = { runs: null, failure: null, truncated: false };

function TestsSection({ id, registration, mayRun, mayAdminister, controls, credential, coordination, onSessionLost }: {
  id: string;
  registration: RegistrationStatus | RegistrationSummary;
  mayRun: boolean;
  mayAdminister: boolean;
  controls: RegistrationControls;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
}) {
  const { t, locale } = useI18n();
  const registrationId = registration.registrationId;
  const [runs, setRuns] = useState<Runs>(NO_RUNS);
  const [loading, setLoading] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  // The detail shows the run as the latest list read has it. An old active run leaves the list when it ends, behind 50
  // newer ones: its detail stays, on the last entry seen. A refusal of access closes it.
  const [selected, setSelected] = useState<TestRunEntry | null>(null);
  const listed = selected && runs.runs?.find(run => run.runId === selected.runId);
  if (listed && listed !== selected) setSelected(listed);
  const [cancelling, setCancelling] = useState<string | null>(null);
  /** Set before the first await: a second click before the re-render sends nothing. */
  const cancelPending = useRef(false);
  const [analysis, setAnalysis] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  const sectionRef = useRef<HTMLDivElement | null>(null);
  const headingRef = useRef<HTMLHeadingElement | null>(null);
  const returnFocus = useRef<DetailReturnTarget | null>(null);
  const reload = useRef<() => void>(() => {});
  const owned = useRef<Set<AbortController>>(new Set());
  useEffect(() => {
    const live = owned.current;
    return () => { for (const controller of live) controller.abort(); live.clear(); };
  }, []);
  const session = useTestRunSession({
    credential, tab: coordination, notify: message => { setError(null); setNotice(message); }, onChanged: () => reload.current(), onSessionLost,
  });
  const owner = session?.owner ?? null;
  // A read uses the session and texts current when it is sent and answered: a language switch reads nothing again.
  const latest = useRef({ session, t });
  useEffect(() => { latest.current = { session, t }; }, [session, t]);

  /** One history read at a time; a request made meanwhile runs once after it, under the session current then. */
  const reading = useRef({ running: false, again: false });
  const readRuns = useCallback(async () => {
    const state = reading.current;
    if (state.running) { state.again = true; return; }
    state.running = true;
    setLoading(true);
    try {
      do {
        state.again = false;
        const reader = latest.current.session;
        if (!reader) return;
        const controller = new AbortController();
        owned.current.add(controller);
        try {
          const at = Date.now();
          const recent = await readRecentRuns(input => reader.read("test_run.history_list", input, controller.signal), registrationId, at);
          if (controller.signal.aborted) return;
          if (latest.current.session !== reader) continue;
          setNow(at);
          setRuns({ ...recent, failure: null });
        } catch (cause) {
          if (controller.signal.aborted) return;
          if (latest.current.session !== reader) continue;
          const access = cause instanceof TestRunFailure && cause.read === "access";
          const message = testRunFailureMessage(cause, latest.current.t("tests.read.failed"));
          // A refusal of access clears what was shown, its detail and its analysis; another failure keeps the runs as stale.
          setRuns(current => (access ? { runs: null, failure: message, truncated: false } : { ...current, failure: message }));
          if (access) { setSelected(null); setAnalysis(false); }
        } finally {
          owned.current.delete(controller);
        }
      } while (state.again);
    } finally {
      state.running = false;
      setLoading(false);
    }
  }, [registrationId]);
  useEffect(() => { reload.current = () => void readRuns(); });
  useEffect(() => { void readRuns(); }, [readRuns, owner]);
  useLiveChange(change => { if (concerns(change, ["tests"], registrationId)) void readRuns(); });

  const anyActive = (runs.runs ?? []).some(activeRun);
  useEffect(() => {
    if (!anyActive) return;
    const timer = window.setInterval(() => { if (!document.hidden) void readRuns(); }, ACTIVE_POLL_MS);
    return () => window.clearInterval(timer);
  }, [anyActive, readRuns]);

  const cancel = async (runId: string) => {
    if (!session || cancelPending.current) return;
    cancelPending.current = true;
    setCancelling(runId);
    setError(null);
    try { await session.write("test_run.cancel", { runId }, t("tests.cancelRequested")); }
    catch (cause) { setNotice(null); setError(testRunFailureMessage(cause, t("projectManage.failure.failed"))); }
    finally { cancelPending.current = false; setCancelling(null); }
  };
  const openDetail = (run: TestRunEntry) => (event: MouseEvent<HTMLButtonElement>) => {
    returnFocus.current = { button: event.currentTarget, identity: run.runId };
    setSelected(run);
  };
  const closedDetail = (event: Event) => {
    event.preventDefault();
    restoreDetailFocus(sectionRef.current, returnFocus.current);
    returnFocus.current = null;
    // The run's row is gone (refused, or out of the window): the section's heading takes the focus.
    if (!sectionRef.current?.contains(document.activeElement)) headingRef.current?.focus();
  };
  const worktreeOf = (path: string) => path.split("/").filter(Boolean).at(-1) ?? path;
  const shownRuns = runs.runs ?? [];

  return (
    <div id={id} ref={sectionRef} className="grid min-w-0 gap-3 rounded-md border border-border/70 p-3" data-tests-section={registrationId} aria-busy={loading}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-2">
        <h4 ref={headingRef} tabIndex={-1} className="text-sm font-medium focus-visible:outline-2 focus-visible:outline-ring">{t("accountTests.title")}</h4>
        <Button variant="ghost" size="sm" onClick={() => void readRuns()} disabled={loading || !session} data-tests-refresh>
          {loading ? <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <RefreshCw aria-hidden className="size-4" />}
          {t("accountTests.refresh")}
        </Button>
      </div>
      {mayRun && <RunForm registration={registration} session={session} controls={controls} credential={credential} coordination={coordination}
        onSessionLost={onSessionLost} onError={message => { setNotice(null); setError(message); }} />}
      {runs.runs === null && !runs.failure && <p role="status" className="text-sm text-muted-foreground">{t("accountTests.loading")}</p>}
      {runs.failure && (
        <Alert variant={runs.runs ? "warning" : "destructive"} data-tests-failure>
          <AlertTriangle aria-hidden /><AlertDescription>{runs.failure}{runs.runs ? ` ${t("tests.stale")}` : ""}</AlertDescription>
        </Alert>
      )}
      {runs.runs !== null && (shownRuns.length === 0
        ? <p className="text-sm text-muted-foreground">{t("accountTests.none")}</p>
        : <ul className="grid min-w-0 gap-2" aria-label={t("accountTests.recent", { name: registration.name })}>
          {shownRuns.map(run => {
            const result = executionResult(run);
            const name = presetParts(run.presetId).name;
            return (
              <li key={run.runId} className="flex min-w-0 flex-wrap items-center justify-between gap-2 rounded-md bg-muted/40 px-3 py-2" data-account-test-run={run.runId}>
                <div className="min-w-0">
                  <p className="min-w-0 break-all text-sm font-medium">{name} <span className="font-normal text-muted-foreground">· {worktreeOf(run.worktreePath)}</span></p>
                  <p className="text-xs text-muted-foreground">{new Date(run.queuedAt).toLocaleString(locale)} · {testDuration(run, now)}</p>
                </div>
                <div className="flex flex-wrap items-center gap-1">
                  <Badge variant="outline" className={["failed", "timed_out", "interrupted"].includes(result) ? "text-destructive" : result === "passed" ? "text-success-foreground" : ""}>{t(`testPhase.${result}`)}</Badge>
                  <Button variant="ghost" size="sm" aria-haspopup="dialog" data-detail-identity={run.runId} aria-label={t("testView.detailsFor", { name, branch: worktreeOf(run.worktreePath) })} onClick={openDetail(run)}>{t("row.details")}</Button>
                  {activeRun(run) && <Button variant="ghost" size="icon-sm" aria-label={t("tests.cancelFor", { name, branch: worktreeOf(run.worktreePath) })}
                    disabled={cancelling !== null || !session} onClick={() => void cancel(run.runId)}><Square aria-hidden /></Button>}
                </div>
              </li>
            );
          })}
        </ul>)}
      {runs.truncated && <p className="text-xs text-muted-foreground" data-tests-truncated>{t("accountTests.truncated")}</p>}
      {error && <Alert variant="destructive" role="alert" data-tests-error><AlertTriangle aria-hidden /><AlertDescription className="break-words">{error}</AlertDescription></Alert>}
      {notice && !error && <p role="status" className="text-sm" data-tests-notice>{notice}</p>}
      <div className="grid min-w-0 gap-2">
        <Button variant="outline" size="sm" className="w-fit" aria-expanded={analysis} onClick={() => setAnalysis(shown => !shown)} data-tests-analysis-toggle>
          {t(analysis ? "accountTests.hideAnalysis" : "accountTests.showAnalysis")}
        </Button>
        {analysis && session && <TelemetryView key={registrationId} registrationId={registrationId} presets={null} headingLevel={5}
          worktrees={registration.worktreePath ? [{ path: registration.worktreePath, branch: null }] : []} session={session} onRefused={() => reload.current()} />}
      </div>
      <Sheet open={selected !== null} onOpenChange={isOpen => { if (!isOpen) setSelected(null); }}>
        <SheetContent closeLabel={t("common.close")} className="overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl" onCloseAutoFocus={closedDetail}>
          {selected && <>
            <SheetHeader className="pr-12">
              <SheetTitle className="break-all">{presetParts(selected.presetId).name}</SheetTitle>
              <SheetDescription className="break-all">{registration.name} · {selected.worktreePath}</SheetDescription>
            </SheetHeader>
            <div className="space-y-4 px-4 pb-6">
              <p>{t("testView.result")}: <Badge variant="outline">{t(listed ? `testPhase.${executionResult(selected)}` : "testView.leftList")}</Badge>{selected.exitCode !== null ? <span className="ml-2 text-sm text-muted-foreground">{t("tests.exitCode", { code: selected.exitCode })}</span> : null}</p>
              <p className="text-sm">{t("testView.atRun")}: {t(`testSource.${selected.attribution}`)}</p>
              <TestRunLiveDetail key={selected.runId} session={session} entry={selected} listed={!!listed} administer={mayAdminister} onChanged={() => reload.current()} />
            </div>
          </>}
        </SheetContent>
      </Sheet>
    </div>
  );
}

/** Queues one discovered preset; presets are discovered on request, and the controller decides admission. */
function RunForm({ registration, session, controls, credential, coordination, onSessionLost, onError }: {
  registration: RegistrationStatus | RegistrationSummary;
  session: TestRunSession | null;
  controls: RegistrationControls;
  credential: ProjectReadCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  onError: (message: string) => void;
}) {
  const { t } = useI18n();
  const registrationId = registration.registrationId;
  const worktreeId = useId();
  const presetId = useId();
  const configuration = useConfigurationSession({ credential, tab: coordination, notify: () => {}, onChanged: () => {}, onSessionLost });
  const [presets, setPresets] = useState<PresetDiscovery | null>(null);
  /** The last discovery's fixed failure text; beside kept presets it marks them as possibly stale. */
  const [discoveryFailure, setDiscoveryFailure] = useState<string | null>(null);
  const [discovering, setDiscovering] = useState(false);
  const discovery = useRef<AbortController | null>(null);
  useEffect(() => () => discovery.current?.abort(), []);
  const [path, setPath] = useState("");
  const [preset, setPreset] = useState("");
  const [pending, setPending] = useState(false);
  /** Set before the first await: a second click before the re-render sends nothing. */
  const sending = useRef(false);
  const discover = async () => {
    if (!configuration || discovery.current) return;
    const controller = new AbortController();
    discovery.current = controller;
    setDiscovering(true);
    setDiscoveryFailure(null);
    try {
      const found = await configuration.read("test_preset.list", { registrationId }, controller.signal);
      if (!controller.signal.aborted) setPresets(found);
    } catch (cause) {
      if (controller.signal.aborted) return;
      const failure = cause instanceof ConfigurationFailure ? cause.read : null;
      // A refusal of access drops what was discovered; another failure keeps it, marked as possibly stale.
      if (failure === "access") setPresets(null);
      setDiscoveryFailure(discoveryFailureText(failure ?? "failed", t));
    } finally {
      if (discovery.current === controller) discovery.current = null;
      if (!controller.signal.aborted) setDiscovering(false);
    }
  };
  const trees = presets?.worktrees ?? [];
  const tree = trees.find(entry => entry.worktreePath === path) ?? trees.find(entry => entry.worktreePath === registration.worktreePath) ?? trees[0];
  const choice = tree?.presets.find(entry => entry.id === preset) ?? tree?.presets[0];
  const run = async () => {
    if (!session || !tree || !choice || sending.current) return;
    sending.current = true;
    setPending(true);
    try {
      let reservationId: string | null;
      try {
        const detail = "ownClaim" in registration ? registration as ClaimedRegistrationStatus : null;
        reservationId = await ownReservation(controls.view, tree.worktreePath, async () => detail);
      } catch {
        onError(t("tests.reservationUnknown"));
        return;
      }
      const mappingVersion = controls.view.mappingVersion;
      await session.write("test_run.enqueue", {
        registrationId, worktreePath: tree.worktreePath, presetId: choice.id,
        ...(mappingVersion === null ? {} : { expectedMappingVersion: mappingVersion }),
        ...(reservationId === null ? {} : { reservationId }),
      }, t("tests.queuedNotice"));
    } catch (cause) {
      onError(testRunFailureMessage(cause, t("projectManage.failure.failed")));
    } finally { sending.current = false; setPending(false); }
  };
  return (
    <div className="grid min-w-0 gap-2" data-account-test-run-form>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <Button variant="outline" size="sm" onClick={() => void discover()} disabled={discovering || !configuration} aria-busy={discovering} data-tests-discover>
          {discovering ? <LoaderCircle aria-hidden className="size-4 animate-spin motion-reduce:animate-none" /> : <RefreshCw aria-hidden className="size-4" />}
          {t("accountConfiguration.discoverPresets")}
        </Button>
        <p className="min-w-0 text-xs text-muted-foreground">{t("accountTests.discoverHint")}</p>
      </div>
      {discoveryFailure && (presets
        ? <Alert variant="warning" role="status" data-discovery-stale><AlertTriangle aria-hidden /><AlertTitle>{t("tests.discoveryStale")}</AlertTitle><AlertDescription>{discoveryFailure}</AlertDescription></Alert>
        : <Alert variant="destructive" data-discovery-error><AlertTriangle aria-hidden /><AlertDescription>{discoveryFailure}</AlertDescription></Alert>)}
      {presets && (trees.length === 0 ? <p className="text-sm text-muted-foreground">{t("accountConfiguration.noWorktrees")}</p> : (
        <div className="grid min-w-0 gap-3 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto] sm:items-end">
          <div className="min-w-0 space-y-2"><Label htmlFor={worktreeId}>{t("testView.worktree")}</Label>
            <Select value={tree?.worktreePath ?? ""} onValueChange={value => { setPath(value); setPreset(""); }}>
              <SelectTrigger id={worktreeId} className="w-full min-w-0 *:data-[slot=select-value]:min-w-0"><SelectValue /></SelectTrigger>
              <SelectContent position="popper" className="max-w-[calc(100vw-2rem)]">{trees.map(entry => <SelectItem key={entry.worktreePath} value={entry.worktreePath}><span className="truncate" title={entry.worktreePath}>{entry.worktreePath}</span></SelectItem>)}</SelectContent>
            </Select>
          </div>
          <div className="min-w-0 space-y-2"><Label htmlFor={presetId}>{t("tests.preset")}</Label>
            <Select value={choice?.id ?? ""} onValueChange={setPreset} disabled={!tree?.presets.length}>
              <SelectTrigger id={presetId} className="w-full min-w-0 *:data-[slot=select-value]:min-w-0"><SelectValue placeholder={t("tests.noPresets")} /></SelectTrigger>
              <SelectContent position="popper" className="max-w-[calc(100vw-2rem)]">{(tree?.presets ?? []).map(entry => { const parts = presetParts(entry.id); return <SelectItem key={entry.id} value={entry.id}><span className="truncate" title={entry.id}>{parts.name} · {parts.adapter}</span></SelectItem>; })}</SelectContent>
            </Select>
          </div>
          <Button onClick={() => void run()} disabled={pending || !session || !choice} data-account-test-run>
            {pending ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <Play aria-hidden />}{t("tests.run")}
          </Button>
        </div>
      ))}
      {tree && tree.presets.length === 0 && <p className="text-sm text-muted-foreground" data-tests-no-presets>{t("tests.noPresets")}</p>}
      {choice && !choice.enqueueable && <p className="text-sm text-muted-foreground">{t("tests.notEnqueueable")}</p>}
    </div>
  );
}
