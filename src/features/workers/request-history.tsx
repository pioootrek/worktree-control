"use client";

import { Ban, ChevronLeft, ChevronRight, CircleAlert, CircleCheck, CircleHelp, CircleSlash, Hourglass, LoaderCircle, RefreshCw, TriangleAlert, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useId, useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Value } from "@/components/value";
import { ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { State } from "@/features/backups/parts";
import { Busy } from "@/features/configuration/section-parts";
import { useFocusPlace } from "@/features/exports/use-focus-place";
import { useNow, When } from "@/features/exports/when";
import { ConfirmDialog } from "@/features/projects/confirm-dialog";
import { randomKey } from "@/features/projects/project-management-model";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import type { ProjectWorker, RemoteRequestItem } from "@/shared/contracts/remote-results";
import { isRemoteFailureCode } from "@/shared/contracts/remote-setup-failures";
import { awaitsConfirmation, cancellable, reasonOf, requestState, type RequestState } from "./request-model";
import { useRequests } from "./use-requests";
import { WorkersFailure, type WorkersSession } from "./use-workers-session";
import type { WorkerMode } from "./worker-model";
import { WRAPS_SMALL } from "./worker-parts";

const RUNNING = "text-foreground [&>svg]:animate-spin motion-reduce:[&>svg]:animate-none";
const STATES = {
  waiting: { icon: Hourglass, key: "workers.requests.state.waiting", className: "text-muted-foreground" },
  assigned: { icon: Hourglass, key: "workers.requests.state.assigned", className: "text-foreground" },
  preparing: { icon: LoaderCircle, key: "workers.requests.state.preparing", className: RUNNING },
  running: { icon: LoaderCircle, key: "workers.requests.state.running", className: RUNNING },
  cancelling: { icon: CircleSlash, key: "workers.requests.state.cancelling", className: "text-warning-foreground" },
  uncertain: { icon: CircleHelp, key: "workers.requests.state.uncertain", className: "text-warning-foreground" },
  succeeded: { icon: CircleCheck, key: "workers.requests.state.succeeded", className: "text-success-foreground" },
  failed: { icon: CircleAlert, key: "workers.requests.state.failed", className: "text-destructive" },
  notRun: { icon: TriangleAlert, key: "workers.requests.state.notRun", className: "text-destructive" },
  cancelled: { icon: Ban, key: "workers.requests.state.cancelled", className: "text-muted-foreground" },
} as const satisfies Record<RequestState, { icon: LucideIcon; key: TranslationKey; className: string }>;

const HEADING = "[data-remote-heading]";
const placeOf = (requestId: string) => `[data-remote-request="${CSS.escape(requestId)}"]`;
const SPENT_KEY = "previous_attempt_outcome_unknown";

/** A cancellation without a confirmation. `open`: it, or one before it, may have arrived, so `key` is sent again. */
interface Refused { session: WorkersSession; requestId: string; key: string; open: boolean; message: string }

/**
 * The tests sent to the workers of one project, by whomever and however, newest first, also those of a worker that is
 * gone. A row says what the worker confirmed; a request to cancel is shown as one until then.
 */
export function RequestHistory({ session, projectId, mode, manages, workers, reads, notify }: {
  session: WorkersSession;
  projectId: string;
  mode: WorkerMode;
  /** The session is known to manage the workers, so it may cancel what others sent. */
  manages: boolean;
  /** Names the workers that are still registered. */
  workers: readonly ProjectWorker[];
  reads: number;
  notify: (message: string) => void;
}) {
  const { t } = useI18n();
  const id = useId();
  const now = useNow();
  const { keep, move } = useFocusPlace();
  const [mine, setMine] = useState(false);
  /** The cursors that led to the page on screen; empty on the first one. */
  const [trail, setTrail] = useState<readonly string[]>([]);
  const cursor = trail.at(-1);
  const { page, receivedAt, failure, reload } = useRequests(session, { projectId, ...(mine ? { mine } : {}), ...(cursor === undefined ? {} : { cursor }) }, reads);
  // The request this page started after is gone, so there is no such page any more.
  if (cursor !== undefined && failure?.reason === "invalid_cursor") setTrail([]);

  /** The request the dialog asks about, by its ID alone: what it says comes from the list on screen. */
  const [asked, setAsked] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [refused, setRefused] = useState<Refused | null>(null);
  const opener = useRef<HTMLElement | null>(null);
  const section = useRef<HTMLElement>(null);
  /** The session on screen, null once this history is gone: an answer for another one says nothing here. */
  const shown = useRef<WorkersSession | null>(null);
  useEffect(() => {
    shown.current = session;
    return () => { shown.current = null; };
  }, [session]);

  const cancel = useCallback(async (requestId: string, earlier: Refused | null) => {
    const key = earlier?.key ?? randomKey();
    setPending(requestId);
    setRefused(null);
    // The button goes with the state that allowed it.
    keep(`${placeOf(requestId)} [data-remote-cancel]`, `${placeOf(requestId)} h3`, HEADING);
    try {
      const { phase, cancellationRequested } = await session.cancel(requestId, key);
      if (shown.current === session) notify(t(phase === "cancelled" ? "workers.requests.cancelled" : phase === "assigned" && cancellationRequested ? "workers.requests.cancelSent" : "workers.requests.cancelLate", { id: requestId }));
    } catch (cause) {
      if (!(cause instanceof WorkersFailure)) throw cause;
      if (shown.current !== session) return;
      const open = cause.open || earlier !== null;
      setRefused({ session, requestId, open, message: open ? t("workers.requests.cancelOpen") : cause.message, key: cause.reason === SPENT_KEY ? randomKey() : key });
    } finally {
      setPending(null);
      // Only the list tells what became of it, whatever the answer was.
      if (shown.current === session) reload();
    }
  }, [keep, notify, reload, session, t]);

  const items = page?.items ?? [];
  const live = items.find(({ requestId }) => requestId === asked) ?? null;
  // A row that left the page, or that the session may no longer see, takes its question with it.
  if (asked !== null && live === null) setAsked(null);
  const kept = refused?.session === session ? refused : null;
  // Once the list shows that nothing is left to cancel, a refusal or a lost answer no longer matters.
  const refusal = kept !== null && items.some(item => item.requestId === kept.requestId && cancellable(item, manages)) ? kept : null;
  const names = new Map(workers.map(({ workerId, name }) => [workerId, name]));
  const turn = (next: readonly string[]) => { setTrail(next); move(HEADING); };
  const older = page?.nextCursor ?? null;

  return (
    <section ref={section} aria-labelledby={`${id}-heading`} className="grid min-w-0 grid-cols-1 gap-3 wrap-break-word" data-remote-requests={projectId}>
      <div className="flex min-w-0 flex-wrap items-center justify-between gap-x-4 gap-y-2">
        <h2 id={`${id}-heading`} tabIndex={-1} className="font-semibold outline-none" data-remote-heading>{t("workers.requests.title")}</h2>
        <div className="flex min-w-0 items-center gap-2">
          <Switch id={`${id}-mine`} checked={mine} onCheckedChange={checked => { setMine(checked); setTrail([]); }} data-remote-mine />
          <Label htmlFor={`${id}-mine`} className="min-w-0 leading-5 font-normal">{t(mode === "better-auth" ? "workers.requests.mine" : "workers.requests.mineInstallation")}</Label>
          <Button type="button" variant="ghost" size="icon" aria-label={t("workers.requests.refresh")} title={t("workers.requests.refresh")} onClick={reload} data-remote-refresh><RefreshCw aria-hidden /></Button>
        </div>
      </div>
      {failure && page && <div className="grid gap-1"><ViewStale at={receivedAt} onRefresh={reload} /><p className="text-xs text-muted-foreground">{failure.message}</p></div>}
      {refusal && (
        <Alert variant={refusal.open ? "warning" : "destructive"} data-remote-refusal={refusal.requestId}><AlertDescription className="wrap-anywhere">
          {t("workers.requests.cancelFailed", { id: refusal.requestId })} {refusal.message}
        </AlertDescription></Alert>
      )}
      {page === null ? failure ? <ViewFailed title={t("workers.requests.unread")} detail={failure.message} onRetry={reload} /> : <ViewLoading shape="table" label={t("workers.requests.reading")} />
        : items.length === 0 ? <p className="max-w-prose text-sm text-muted-foreground" data-remote-empty>{t(cursor !== undefined ? "workers.requests.noneOlder" : mine ? "workers.requests.noneMine" : "workers.requests.none")}</p>
          : (
            <ul className="min-w-0 divide-y rounded-lg border" aria-labelledby={`${id}-heading`}>
              {items.map(item => (
                <RequestRow key={item.requestId} item={item} worker={names.get(item.workerId) ?? null} now={now} marksOwn={mode === "better-auth" && !mine}
                  offersCancel={cancellable(item, manages)} busy={pending !== null} sending={pending === item.requestId}
                  onCancel={button => { opener.current = button; setAsked(item.requestId); }} />
              ))}
            </ul>
          )}
      {(cursor !== undefined || older !== null) && (
        <nav aria-label={t("workers.requests.pages")} className="flex min-w-0 flex-wrap items-center justify-between gap-2">
          <Button type="button" variant="outline" size="sm" className={WRAPS_SMALL} disabled={cursor === undefined} onClick={() => turn(trail.slice(0, -1))} data-remote-previous><ChevronLeft aria-hidden />{t("workers.requests.newer")}</Button>
          <Button type="button" variant="outline" size="sm" className={WRAPS_SMALL} disabled={older === null} onClick={() => { if (older !== null) turn([...trail, older]); }} data-remote-next>{t("workers.requests.older")}<ChevronRight aria-hidden /></Button>
        </nav>
      )}
      {live && (
        <ConfirmDialog open onOpenChange={open => { if (!open) setAsked(null); }} title={t("workers.requests.cancelTitle", { id: live.requestId })} description={t("workers.requests.cancelExplain")}
          confirmLabel={t("workers.requests.cancelConfirm")} instead={t("workers.requests.cancelKeep")} mark="data-remote-confirm" disabled={!cancellable(live, manages) || pending !== null}
          onConfirm={() => { if (cancellable(live, manages) && pending === null) void cancel(live.requestId, kept?.requestId === live.requestId && kept.open ? kept : null); }}
          onCloseAutoFocus={event => {
            event.preventDefault();
            // Empty once another project or view took the place of this one, which has its own focus.
            const here = section.current;
            if (here) (opener.current?.isConnected ? opener.current : here.querySelector<HTMLElement>(`${placeOf(live.requestId)} h3`) ?? here.querySelector<HTMLElement>(HEADING))?.focus();
          }}>
          <div className="grid min-w-0 gap-1.5 text-sm">
            <p className="wrap-anywhere"><span className="font-mono">{live.presetId}</span>, {names.get(live.workerId) ?? live.workerId}</p>
            {!live.own && <p className="font-medium">{t("workers.requests.cancelOther")}</p>}
            {!cancellable(live, manages) && <p role="status">{t("workers.requests.cancelNothing")}</p>}
          </div>
        </ConfirmDialog>
      )}
    </section>
  );
}

function RequestRow({ item, worker, now, marksOwn, offersCancel, busy, sending, onCancel }: {
  item: RemoteRequestItem;
  /** The name of the worker, null for one that is not registered for the project any more. */
  worker: string | null;
  now: number;
  marksOwn: boolean;
  offersCancel: boolean;
  /** A cancellation is on its way, of this request when `sending`. */
  busy: boolean;
  sending: boolean;
  onCancel: (button: HTMLElement) => void;
}) {
  const { t } = useI18n();
  const state = requestState(item);
  const { icon, key, className } = STATES[state];
  const { requestId, workerId, presetId, commitSha, createdAt, own } = item;
  const code = reasonOf(item);
  const why = code !== null ? isRemoteFailureCode(code) ? t(`workers.failure.${code}`) : t("workers.requests.codeUnknown") : state === "failed" || state === "notRun" ? t("workers.requests.noReason") : null;
  return (
    <li className="@container grid min-w-0 grid-cols-1 gap-2.5 px-3 py-3 sm:px-4" data-remote-request={requestId} data-remote-state={state}>
      <div className="grid min-w-0 grid-cols-1 items-start gap-x-6 gap-y-2.5 @3xl:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_minmax(0,1.4fr)_7rem]">
        <div className="grid min-w-0 grid-cols-1 justify-items-start gap-0.5">
          <h3 tabIndex={-1} className="font-mono text-sm font-medium wrap-anywhere outline-none">{presetId}</h3>
          <p className="text-sm text-muted-foreground wrap-anywhere">{worker ?? <span className="font-mono text-xs">{workerId}</span>}</p>
          {marksOwn && own && <Badge variant="secondary">{t("workers.requests.own")}</Badge>}
        </div>
        <div className="flex min-w-0 flex-wrap items-start justify-between gap-x-4 gap-y-0.5 @3xl:grid @3xl:justify-start">
          <State icon={icon} className={className}>{t(key)}</State>
          <When at={createdAt} now={now} className="text-sm" />
        </div>
        <div className="grid min-w-0 grid-cols-2 gap-x-4">
          <Value kind="id" value={requestId} label={t("workers.requests.id")} />
          <Value kind="commit" value={commitSha} />
        </div>
        {offersCancel && (
          <Button type="button" variant="outline" size="sm" className={`${WRAPS_SMALL} justify-self-start aria-disabled:opacity-50 @3xl:justify-self-end`} aria-label={t("workers.requests.cancelOf", { id: requestId })} aria-disabled={busy || undefined}
            onClick={event => { if (!busy) onCancel(event.currentTarget); }} data-remote-cancel>{sending ? <Busy /> : <Ban aria-hidden />}{t("workers.requests.cancel")}</Button>
        )}
      </div>
      {state === "uncertain" && <p className="max-w-prose text-sm" data-remote-uncertain>{t("workers.requests.uncertainWhy")}</p>}
      {awaitsConfirmation(item) && <p className="max-w-prose text-sm" data-remote-unconfirmed>{t("workers.requests.unconfirmed")}</p>}
      {why !== null && <p className="max-w-prose text-sm text-muted-foreground wrap-anywhere" data-remote-reason={code ?? ""}>{why}{code !== null && <> <code className="text-xs">{code}</code></>}</p>}
    </li>
  );
}
