"use client";

import { Archive, CircleAlert, CircleCheck, CircleSlash, Hourglass, Pencil, RefreshCw, Trash2, TriangleAlert, Unplug, UserCog, Wrench, type LucideIcon } from "lucide-react";
import { useCallback, useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Value } from "@/components/value";
import { formatAge } from "@/components/view-state";
import { State } from "@/features/backups/parts";
import { Busy } from "@/features/configuration/section-parts";
import { useNow } from "@/features/exports/when";
import { ConfirmDialog } from "@/features/projects/confirm-dialog";
import { randomKey } from "@/features/projects/project-management-model";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import { namedAccount, type Agents } from "./use-agents";
import { WorkersFailure, type WorkersSession } from "./use-workers-session";
import { standingOf, withdrawable, withdrawalInput, type RegisterInput, type Standing, type WorkersPlace } from "./worker-model";
import { hindranceText } from "./worker-texts";
import { RegistrationFailure, useKept, WRAPS_SMALL, type WorkerPlaces } from "./worker-parts";

const STANDINGS = {
  working: { icon: CircleCheck, key: "workers.state.working", className: "text-success-foreground" },
  silent: { icon: Unplug, key: "workers.state.silent", className: "text-warning-foreground" },
  waiting: { icon: Hourglass, key: "workers.state.waiting", className: "text-muted-foreground" },
  archived: { icon: Archive, key: "workers.state.archived", className: "text-muted-foreground" },
  role: { icon: CircleAlert, key: "workers.state.stopped", className: "text-destructive" },
  register: { icon: CircleAlert, key: "workers.state.stopped", className: "text-destructive" },
  blocked: { icon: CircleSlash, key: "workers.state.stopped", className: "text-destructive" },
} as const satisfies Record<Standing, { icon: LucideIcon; key: TranslationKey; className: string }>;

/** Whether the worker can take work, in a word; one that fell silent says since when. */
export function WorkerStanding({ worker, place, now }: { worker: ProjectWorker; place: WorkersPlace; now: number }) {
  const { t, locale } = useI18n();
  const { icon, key, className } = STANDINGS[standingOf(worker, place)];
  return <State icon={icon} className={className}>{t(key, { age: worker.lastContactAt === null ? "" : formatAge(locale, Date.parse(worker.lastContactAt), now) })}</State>;
}

/** A withdrawal that was not confirmed; the same request is sent again while its outcome is open. */
interface Withdrawal { worker: ProjectWorker; input: RegisterInput; key: string; failure: WorkersFailure }

export function WorkerList({ session, workers, projectId, place, agents, manage, places, onWithdrawn, onChanged, onEdit, onSetup }: {
  session: WorkersSession;
  workers: readonly ProjectWorker[];
  projectId: string;
  place: WorkersPlace;
  agents: Agents;
  manage: boolean;
  places: WorkerPlaces;
  /** The last one takes this list with it, so what follows is up to the view. */
  onWithdrawn: (worker: ProjectWorker) => void;
  onChanged: () => void;
  onEdit: (worker: ProjectWorker) => void;
  onSetup: (worker: ProjectWorker) => void;
}) {
  const { t } = useI18n();
  const now = useNow();
  const { mode } = place;
  // An archived project only lets its workers go.
  const editable = manage && !place.archived;
  const [asked, setAsked] = useState<ProjectWorker | null>(null);
  const question = useKept(asked);
  const [pending, setPending] = useState<string | null>(null);
  const [failed, setFailed] = useState<Withdrawal | null>(null);
  const renews = question !== null && withdrawalInput(question, projectId, mode).replaceExecutor === true;
  const opener = useRef<HTMLElement | null>(null);

  const withdraw = useCallback(async (worker: ProjectWorker, input: RegisterInput, key: string) => {
    setPending(worker.workerId);
    setFailed(null);
    try {
      await session.register(input, key);
      onWithdrawn(worker);
    } catch (cause) {
      if (!(cause instanceof WorkersFailure)) throw cause;
      setFailed({ worker, input, key, failure: cause });
    } finally {
      setPending(null);
      onChanged();
    }
  }, [onChanged, onWithdrawn, session]);
  // Once the worker is gone from the list, its lost answer no longer matters.
  const failure = failed !== null && workers.some(({ workerId }) => workerId === failed.worker.workerId) ? failed : null;

  return (
    <div className="grid min-w-0 grid-cols-1 gap-3">
      {failure && (
        <div className="grid justify-items-start gap-2" data-worker-withdraw-failure>
          <p className="text-sm font-medium wrap-anywhere">{t("workers.withdraw.failed", { name: failure.worker.name })}</p>
          <RegistrationFailure failure={failure.failure} onReauthenticate={places.reauthenticate} />
          {failure.failure.write !== "freshLogin" && (
            <Button type="button" variant="outline" size="sm" className={WRAPS_SMALL} disabled={pending !== null} onClick={() => void withdraw(failure.worker, failure.input, failure.failure.open && failure.failure.reason !== "previous_attempt_outcome_unknown" ? failure.key : randomKey())}>
              <RefreshCw aria-hidden />{t("workers.sendAgain")}
            </Button>
          )}
        </div>
      )}
      <ul className="min-w-0 divide-y rounded-lg border" aria-label={t("workers.title")} data-worker-list>
        {workers.map(worker => {
          const standing = standingOf(worker, place);
          const account = typeof worker.accountId === "string" ? namedAccount(agents, worker.accountId) : worker.accountId;
          const why = hindranceText(standing, account, mode, t);
          const { workerId, name } = worker;
          return (
            <li key={workerId} className="@container grid min-w-0 grid-cols-1 gap-3 px-3 py-3 sm:px-4" data-worker={workerId} data-standing={standing}>
              <div className={cn("grid min-w-0 grid-cols-1 gap-x-6 gap-y-3 @3xl:items-start", manage ? "@3xl:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)_20rem]" : "@3xl:grid-cols-[minmax(0,1fr)_minmax(0,1.3fr)]")}>
                <div className="grid min-w-0 grid-cols-1 gap-1">
                  <h2 className="font-medium wrap-anywhere">{name}</h2>
                  <WorkerStanding worker={worker} place={place} now={now} />
                  <Value kind="id" value={workerId} label={t("workers.id")} hideLabel className="text-muted-foreground" />
                  {typeof account === "string" && <p className="flex min-w-0 items-start gap-1.5 text-xs text-muted-foreground"><UserCog aria-hidden className="mt-px size-3.5 shrink-0" /><span className="min-w-0 wrap-anywhere">{t("workers.signsInAs", { account })}</span></p>}
                </div>
                <Presets ids={worker.presetIds} />
                {manage && (
                  <div className="flex flex-wrap items-center gap-2 @3xl:justify-end">
                    {editable && <Button type="button" variant="outline" size="sm" className={WRAPS_SMALL} aria-label={t("workers.setupOf", { name })} onClick={() => onSetup(worker)} data-worker-setup><Wrench aria-hidden />{t("workers.setup")}</Button>}
                    {editable && <Button type="button" variant="outline" size="sm" className={WRAPS_SMALL} aria-label={t("workers.editOf", { name })} onClick={() => onEdit(worker)} data-worker-edit><Pencil aria-hidden />{t("workers.edit")}</Button>}
                    {withdrawable(worker, mode) && (
                      <Button type="button" variant="ghost" size="sm" className={WRAPS_SMALL} aria-label={t("workers.withdrawOf", { name })} disabled={pending !== null} onClick={event => { opener.current = event.currentTarget; setAsked(worker); }} data-worker-withdraw>
                        {pending === workerId ? <Busy /> : <Trash2 aria-hidden />}{t("workers.withdraw")}
                      </Button>
                    )}
                  </div>
                )}
              </div>
              {why !== null && (
                <Alert variant="warning" role="note" data-worker-why={standing}><TriangleAlert aria-hidden /><AlertDescription className="grid justify-items-start gap-2">
                  <span className="wrap-anywhere">{why}</span>
                  {standing === "role" && places.roles && <Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "text-foreground")} onClick={places.roles}><UserCog aria-hidden />{t("workers.openRoles")}</Button>}
                  {standing === "register" && editable && <Button type="button" variant="outline" size="sm" className={cn(WRAPS_SMALL, "text-foreground")} onClick={() => onEdit(worker)}><RefreshCw aria-hidden />{t("workers.registerAgain")}</Button>}
                </AlertDescription></Alert>
              )}
              {standing === "silent" && <p className="max-w-prose text-sm text-muted-foreground">{t("workers.why.silent")}</p>}
            </li>
          );
        })}
      </ul>
      <ConfirmDialog open={asked !== null} onOpenChange={open => { if (!open) setAsked(null); }} title={t("workers.withdraw.title", { name: question?.name ?? "" })} description={t(renews ? "workers.withdraw.renews" : "workers.withdraw.explain")} confirmLabel={t("workers.withdraw.confirm")}
        onConfirm={() => { if (asked) void withdraw(asked, withdrawalInput(asked, projectId, mode), randomKey()); }}
        onCloseAutoFocus={event => { event.preventDefault(); if (opener.current?.isConnected) opener.current.focus(); }}>
        {renews && (
          <ul className="grid list-disc gap-1.5 pl-5 text-sm" data-worker-withdraw-renews>
            <li>{t(mode === "open" ? "workers.withdraw.renewsOpen" : "workers.withdraw.renewsToken")}</li>
            <li>{t("workers.replace.ends")}</li>
            <li>{t(mode === "open" ? "workers.replace.refusedOpen" : "workers.replace.refused")}</li>
          </ul>
        )}
      </ConfirmDialog>
    </div>
  );
}

/** What it runs. */
export function Presets({ ids }: { ids: readonly string[] }) {
  const { t } = useI18n();
  return (
    <div className="grid min-w-0 grid-cols-1 content-start gap-1">
      <p className="text-xs text-muted-foreground">{t("workers.runs")}</p>
      <ul className="flex min-w-0 flex-wrap gap-1.5">
        {ids.map(id => <li key={id} className="min-w-0"><Badge variant="secondary" className="h-auto max-w-full font-mono whitespace-normal wrap-anywhere">{id}</Badge></li>)}
      </ul>
    </div>
  );
}
