"use client";

import { Archive, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";

import { Button } from "@/components/ui/button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Verdict } from "@/components/verdict";
import { ViewEmpty, ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { useCommands, type Command } from "@/features/commands";
import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { useFocusPlace } from "@/features/exports/use-focus-place";
import { useNow } from "@/features/exports/when";
import { useUnsavedChanges, type LeaveQuestion } from "@/features/navigation/unsaved-changes";
import type { OperationCredential } from "@/features/operations/operation-client";
import { useI18n } from "@/i18n/provider";
import { Activity } from "./activity";
import { backupVerdict, goodCopies, lastGoodCopy, needs, offHostCopies, restoreEnded, working, type BackupEntry, type CopyFilter, type SessionMode } from "./backup-model";
import { copyAge } from "./backup-texts";
import { CopyList } from "./copy-list";
import { JobList } from "./job-list";
import { Needs, type BackupTab } from "./needs";
import { PLACES } from "./parts";
import { Protection } from "./protection";
import { RemotePanel } from "./remote-panel";
import { CurrentFirst, RestoreDecision, RestoreProgress } from "./restore-page";
import { RulesPanel, Setup } from "./rules-panel";
import { newRequest } from "./saved-request";
import { useBackups } from "./use-backups";
import { useBackupsSession } from "./use-backups-session";
import { useCheck } from "./use-check";
import { useTracked } from "./use-tracked";
import { useTransferRequests } from "./use-transfer-requests";

/** Refusals of a restore that say the copy is not the one the check has passed. */
const COPY_AT_FAULT: ReadonlySet<string | null> = new Set(["backup_invalid", "backup_changed", "backup_not_found"]);
const TABS = ["copies", "requests", "offHost", "rules"] as const satisfies readonly BackupTab[];

interface SignedIn {
  credential: OperationCredential;
  coordination: TabCoordination;
  onSessionLost: () => void;
  /** How people sign in to this installation, which decides how it is opened again after a restore. */
  mode: SessionMode;
  accountId: string | null;
  /**
   * Tells the shell of the restore this tab asked for. `stopping`: the controller stops because it was accepted, null
   * while that is being asked. `followed`: its end is not known yet, so it is asked about in every view.
   */
  onRestoring: (stopping: boolean | null, followed: boolean) => void;
}

/** The restore this tab asked for, and what the shell is told of it. */
function useRestoration({ credential, coordination, onSessionLost, accountId, onRestoring }: Omit<SignedIn, "mode">) {
  const session = useBackupsSession({ credential, tab: coordination, onSessionLost });
  const owner = accountId === null ? "installation" : `account:${accountId}`;
  const restoration = useTracked(session, "restore", owner);
  const restore = restoration.tracked;
  const underway = restore?.phase === "accepted" && !restoreEnded(restore.job) ? restore : null;
  /** Accepted and not at its end: the controller stops, and nothing is asked of it but the state of the restore. */
  const restoring = underway !== null && underway.contact !== "unclear";
  const open = restore?.phase === "open" && restore.answer !== "absent" ? restore.answer : null;
  /** Whether it was accepted is being asked, as after the change to another view: the shell keeps what it was told. */
  const stopping = open !== null && open !== "unclear" ? null : restoring;
  const followed = restore?.phase === "sending" || open !== null || underway !== null;
  useEffect(() => { onRestoring(stopping, followed); }, [followed, onRestoring, stopping]);
  return { session, owner, restoration, underway, restoring };
}

/**
 * Follows a restore while the backups are not on screen, so that the shell learns that the controller stops for it, and
 * of its end.
 * It is part of this file because the controller that would serve another one is about to stop.
 */
export function RestoreWatch(signedIn: Omit<SignedIn, "mode">) {
  useRestoration(signedIn);
  return null;
}

/**
 * The copies of the whole installation: whether they keep the data safe, what goes on, what needs the user, and the
 * restore of one of them, which ends the work of this controller. A create or a restore stays known to the tab until
 * its end, whatever the user does meanwhile.
 */
export function BackupsView({ notify, ...signedIn }: SignedIn & { notify: (message: string) => void }) {
  const { mode } = signedIn;
  const { t, locale } = useI18n();
  const now = useNow();
  const { session, owner, restoration, underway, restoring } = useRestoration(signedIn);
  const restore = restoration.tracked;
  /** Something answers, but not what became of the accepted restore: the controller may just as well go on. */
  const unclear = underway?.contact === "unclear";
  const { overview, remote, remoteAskedAt, receivedAt, failure, remoteFailure, loading, refresh } = useBackups(session, restoring);
  const creation = useTracked(session, "create", owner, overview?.operations);
  const transfers = useTransferRequests(session, remote, remoteAskedAt, refresh);
  const { check, start: startCheck, stop: stopCheck } = useCheck(session);
  const [tab, setTab] = useState<BackupTab>("copies");
  const [filter, setFilter] = useState<CopyFilter>("all");
  /** The one day the list shows; null for all. */
  const [day, setDay] = useState<number | null>(null);
  /** The copy whose page is open, as it was listed, and since when. */
  const [page, setPage] = useState<{ copy: BackupEntry; openedAt: number } | null>(null);
  const { keep, move } = useFocusPlace();

  // The commands for the way back are on this page, and the controller that serves it is gone: say so before it closes.
  useEffect(() => {
    if (!restoring) return;
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [restoring]);

  const { send: sendCreate } = creation;
  const { send: sendRestore, dismiss: dismissRestore } = restoration;
  const made = creation.tracked;
  const making = made?.phase === "sending" || (made?.phase === "open" && made.answer !== "absent") || (made?.phase === "accepted" && working(made.job));
  const creatable = overview !== null && overview.policy.destinations.length > 0 && overview.policy.networkActions.includes("create");
  const blocked = making ? t(made?.phase === "open" ? "backups.create.open" : "backups.create.already") : underway !== null ? t("backups.create.restoring") : null;

  // The end of the followed copy, and an accepted one, are news for the lists.
  const progress = made?.phase === "accepted" ? `${made.job.operationId} ${made.job.state}` : made?.phase === "refused" ? made.request.key : null;
  useEffect(() => { if (progress !== null) refresh(); }, [progress, refresh]);
  /** The check no longer holds for the copy that was refused. */
  const outdated = restore?.phase === "refused" && COPY_AT_FAULT.has(restore.reason) ? restore.request : null;
  useEffect(() => { if (outdated !== null) refresh(); }, [outdated, refresh]);

  const create = useCallback(() => sendCreate(newRequest(null)), [sendCreate]);
  const open = useCallback((copy: BackupEntry) => {
    // A page opened anew starts without the refusal of an earlier decision.
    if (restore?.phase === "refused") dismissRestore();
    if (check?.backupId !== copy.id || check.phase === "failed") void startCheck(copy.id);
    setPage({ copy, openedAt: Date.now() });
    move(PLACES.heading);
  }, [check, dismissRestore, move, restore, startCheck]);
  const back = useCallback(() => {
    setPage(null);
    if (check?.phase !== "running") stopCheck();
    if (restore?.phase === "refused") dismissRestore();
    move(...(page ? [PLACES.copy(page.copy.id)] : []), PLACES.tab("copies"));
  }, [check, dismissRestore, move, page, restore, stopCheck]);
  const checkSeconds = overview?.policy.timeoutSeconds;
  const confirm = useCallback(({ id, createdAt }: BackupEntry) => {
    sendRestore(newRequest({ id, createdAt }, checkSeconds));
    move(PLACES.heading);
  }, [checkSeconds, move, sendRestore]);
  const endRestore = useCallback(() => {
    dismissRestore();
    stopCheck();
    setPage(null);
    refresh();
    move(PLACES.tab("copies"));
  }, [dismissRestore, move, refresh, stopCheck]);
  const checkAgain = useCallback((id: string) => {
    if (restore?.phase === "refused") dismissRestore();
    void startCheck(id);
  }, [dismissRestore, restore, startCheck]);
  /** One day alone, or all of them again: the focus goes to what undoes the choice. */
  const showDay = useCallback((start: number) => {
    if (start === day) { setDay(null); return; }
    setDay(start);
    setTab("copies");
    move(PLACES.dayClear);
  }, [day, move]);
  const showAllDays = useCallback(() => {
    setDay(null);
    move(...(day === null ? [] : [PLACES.day(day)]), PLACES.tab("copies"));
  }, [day, move]);
  const showTab = useCallback((next: BackupTab) => { setTab(next); move(PLACES.tab(next)); }, [move]);
  const sendTransfer = useCallback(async (backupId: string, generation: number | null) => {
    keep(PLACES.transfer(backupId), PLACES.tab("offHost"));
    if (await transfers.send(backupId, generation)) notify(t(generation === null ? "backups.reupload.accepted" : "backups.transfer.accepted"));
  }, [keep, notify, t, transfers]);

  /** What leaving the view asks about: an outcome that is not known yet. */
  const question = useMemo<LeaveQuestion | null>(() => {
    const ask = (what: "create" | "restore" | "transfer") => ({ title: t("backups.leave.title"), description: t(`backups.leave.${what}`), confirmLabel: t("backups.leave.confirm") });
    if (restore?.phase === "sending" || unclear || (restore?.phase === "open" && restore.answer !== "absent")) return ask("restore");
    if (made?.phase === "sending" || (made?.phase === "open" && made.answer !== "absent")) return ask("create");
    return transfers.requests.some(({ phase }) => phase !== "refused") ? ask("transfer") : null;
  }, [made, restore, t, transfers.requests, unclear]);
  useUnsavedChanges(question !== null, useCallback(() => {}, []), question);

  useCommands("view", useMemo<Command[]>(() => [
    ...(creatable ? [{ id: "backups.create", title: t("backups.create"), icon: Archive, run: create, ...(blocked === null ? {} : { disabled: blocked }) }] : []),
    { id: "backups.refresh", title: t("backups.refresh"), icon: RefreshCw, run: refresh, ...(restoring ? { disabled: t("backups.create.restoring") } : {}) },
  ], [blocked, creatable, create, refresh, restoring, t]));

  // A restore on its way or unanswered keeps its page; the controller may be gone, so it does not wait for the lists.
  const followed = restore !== null && restore.phase !== "refused" ? restore : null;
  const unattended = followed !== null && (underway !== null || (followed.phase === "open" && (followed.answer === "silent" || followed.answer === "unclear")) || (followed.phase === "open" && overview === null && failure !== null));
  if (followed && (unattended || page !== null)) {
    const ended = followed.phase === "accepted" && underway === null;
    return <RestoreProgress tracked={followed} mode={mode} onSendAgain={restoration.repeat} onDismiss={endRestore} onBack={unattended || ended || overview === null ? null : back} />;
  }

  if (overview === null) return failure ? <ViewFailed title={t("backups.unread")} detail={failure.message} onRetry={refresh} /> : <ViewLoading shape="figures" />;
  const stale = failure && <div className="grid gap-1"><ViewStale at={receivedAt} onRefresh={refresh} /><p className="text-xs text-muted-foreground">{failure.message}</p></div>;

  if (page !== null) {
    const { copy, openedAt } = page;
    const present = made?.phase === "accepted" && made.job.state === "succeeded" && Date.parse(made.job.createdAt) >= openedAt - 60_000 ? made.job : null;
    const since = present && (overview.copies.find(({ id }) => id === present.backupId)?.createdAt ?? present.createdAt);
    return (
      <div className="grid min-w-0 gap-5" data-backups-view>
        {stale}
        <RestoreDecision key={copy.id} copy={copy} newer={goodCopies(overview.copies).filter(({ createdAt }) => copy.createdAt !== null && Date.parse(createdAt) > Date.parse(copy.createdAt)).length} now={now} mode={mode}
          check={check?.backupId === copy.id && outdated?.copy?.id !== copy.id ? check : null} allowed={overview.policy.networkActions.includes("restore")} refusal={restore?.phase === "refused" ? restore.message : null}
          current={<>{creatable && <CurrentFirst running={making} made={since} onCreate={create} />}{made?.phase === "refused" && <p role="alert" className="text-sm text-destructive">{made.message}</p>}</>}
          onCheck={() => checkAgain(copy.id)} onRestore={() => confirm(copy)} onBack={back} />
      </div>
    );
  }

  const { copies, operations, policy } = overview;
  const last = lastGoodCopy(copies);
  const found = needs(overview, remote, now);
  const verdict = backupVerdict(overview, remote, now, { stale: failure !== null, remoteUnread: remoteFailure !== null });
  const age = last ? copyAge(locale, last.createdAt, now) : "";
  const checked = copies.find(({ id }) => id === check?.backupId) ?? null;
  const configured = policy.destinations.length > 0;
  const createButton = creatable && (
    <Button type="button" className="h-auto min-h-8 max-w-full shrink whitespace-normal" aria-disabled={blocked !== null || undefined} aria-describedby={blocked === null ? undefined : "backup-create-blocked"} onClick={() => { if (blocked === null) create(); }} data-backup-create><Archive aria-hidden />{t("backups.create")}</Button>
  );
  return (
    <div className="grid min-w-0 gap-5" aria-busy={loading || undefined} data-backups-view>
      {stale}
      <div className="min-w-0">
        <Verdict tone={!configured ? "problem" : verdict.tone} text={!configured ? t("backups.verdict.off") : verdict.text === "attention" && found.length === 1 ? t("backups.verdict.one", { need: t(`backups.need.${found[0].id}.title`), age }) : t(`backups.verdict.${verdict.text}`, { age })}
          action={<div className="grid max-w-full gap-1"><div className="flex flex-wrap items-center gap-2">
            <Button type="button" variant="ghost" size="icon" aria-label={t("backups.refresh")} title={t("backups.refresh")} onClick={refresh}><RefreshCw aria-hidden className={loading ? "animate-spin motion-reduce:animate-none" : undefined} /></Button>
            {copies.length > 0 && createButton}
          </div>
            {creatable && blocked !== null && <p id="backup-create-blocked" className="text-xs text-pretty text-muted-foreground">{blocked}</p>}
          </div>} />
        <Activity overview={overview} remote={remote} now={now} creation={creation} restoration={restoration} check={followed ? null : check} checked={checked?.createdAt ?? null} onOpenCheck={() => { if (checked) open(checked); }}
          onOpenRestore={() => { const copy = copies.find(({ id }) => id === restore?.request.copy?.id); if (copy) { setPage({ copy, openedAt: Date.now() }); move(PLACES.heading); } }} />
      </div>
      {!configured && <Setup />}
      {configured && copies.length > 0 && <Needs found={found} onCreate={creatable && blocked === null ? create : null} onTab={showTab} />}
      {configured && <Protection overview={overview} remote={remote} unread={remoteFailure !== null} found={found} now={now} day={day} onDay={showDay} />}
      {configured && !creatable && <p className="max-w-prose text-sm text-muted-foreground" data-backup-create-off>{t("backups.create.notAllowed")}</p>}
      {(configured || copies.length > 0 || operations.length > 0) && (
        <Tabs value={tab} onValueChange={value => setTab(value as BackupTab)} className="min-w-0 gap-4">
          <TabsList aria-label={t("backups.title")} className="min-h-8 max-w-full flex-wrap justify-start group-data-horizontal/tabs:h-auto">{TABS.map(id => <TabsTrigger key={id} value={id} className="h-6.5 flex-none" data-backup-tab={id}>{t(`backups.tab.${id}`)}</TabsTrigger>)}</TabsList>
          <TabsContent value="copies" className="min-w-0">
            <h2 className="sr-only">{t("backups.copies")}</h2>
            {copies.length === 0 ? <ViewEmpty title={t("backups.empty")} description={t("backups.emptyHint")} action={createButton} />
              : <CopyList copies={copies} newest={last?.id ?? null} offHost={remote?.enabled ? offHostCopies(remote) : null} now={now} filter={filter} onFilter={setFilter} day={day} onAnyDay={showAllDays} restorable={policy.networkActions.includes("restore")} onOpen={open} />}
          </TabsContent>
          <TabsContent value="requests" className="min-w-0"><h2 className="sr-only">{t("backups.tab.requests")}</h2><JobList jobs={operations} now={now} /></TabsContent>
          <TabsContent value="offHost" className="min-w-0"><h2 className="sr-only">{t("backups.tab.offHost")}</h2><RemotePanel overview={overview} remote={remote} failure={remoteFailure} now={now} requests={transfers.requests} onSend={(backupId, generation) => void sendTransfer(backupId, generation)} onRetry={refresh} /></TabsContent>
          <TabsContent value="rules" className="min-w-0"><h2 className="sr-only">{t("backups.tab.rules")}</h2><RulesPanel overview={overview} /></TabsContent>
        </Tabs>
      )}
    </div>
  );
}
