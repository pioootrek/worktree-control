"use client";

import { CirclePause, CirclePlay, CirclePower, History, LoaderCircle, Pencil, Play, TriangleAlert, UserRound, type LucideIcon } from "lucide-react";
import { useCallback, useId, useState } from "react";

import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { formatInterval } from "@/features/backups/backup-model";
import { Busy } from "@/features/configuration/section-parts";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { UserScheduleDto } from "@/shared/contracts/user-backup-results";
import {
  FAULT_KEYS, policyFaults, RESULT_REASON_KEYS, scheduleState, sortSchedules, SUSPENSION_KEYS, switched, tooManyOn, type ExportsOverview, type ScheduleSave, type ScheduleState,
} from "./exports-model";
import { ResultState } from "./result-state";
import { ExportsFailure, unsettled, type ExportsSession } from "./use-exports-session";
import { When } from "./when";

const STATES = {
  onTime: { icon: CirclePlay, key: "exports.state.onTime", className: "text-success-foreground" },
  running: { icon: LoaderCircle, key: "exports.state.running", className: "text-success-foreground [&>svg]:animate-spin motion-reduce:[&>svg]:animate-none" },
  off: { icon: CirclePower, key: "exports.state.off", className: "text-muted-foreground" },
  suspended: { icon: CirclePause, key: "exports.state.suspended", className: "text-warning-foreground" },
  attention: { icon: TriangleAlert, key: "exports.state.attention", className: "text-warning-foreground" },
} as const satisfies Record<ScheduleState["kind"], { icon: LucideIcon; key: TranslationKey; className: string }>;

/** What one row last asked for and did not get. */
interface RowFailure { scheduleId: string; message: string; /** Sent again as it was, because its outcome is open. */ again: ScheduleSave | null }

/** Every schedule with its state, its next and its last export, and what the user may do with it. */
export function ScheduleList({ session, overview, now, projectName, onEdit, onResults, onChanged, notify }: {
  session: ExportsSession;
  overview: ExportsOverview;
  now: number;
  projectName: (projectId: string) => string;
  onEdit: (schedule: UserScheduleDto) => void;
  onResults: (scheduleId: string) => void;
  /** The controller may hold another state than the one on screen. */
  onChanged: () => void;
  notify: (message: string) => void;
}) {
  const { t } = useI18n();
  const [pending, setPending] = useState<string | null>(null);
  const [failure, setFailure] = useState<RowFailure | null>(null);

  const save = useCallback(async (input: ScheduleSave) => {
    const scheduleId = input.scheduleId!;
    setPending(scheduleId);
    setFailure(null);
    try {
      await session.write("user_backup.save", input);
      notify(t(input.enabled ? "exports.saved.on" : "exports.saved.off", { project: projectName(input.projectId) }));
    } catch (cause) {
      if (!(cause instanceof ExportsFailure)) throw cause;
      setFailure({ scheduleId, message: cause.message, again: unsettled(cause) ? input : null });
    } finally {
      setPending(null);
      onChanged();
    }
  }, [notify, onChanged, projectName, session, t]);

  return (
    <ul className="min-w-0 divide-y rounded-lg border" aria-label={t("exports.schedules")} data-export-schedules>
      {sortSchedules(overview.schedules).map(schedule => (
        <ScheduleRow key={schedule.scheduleId} schedule={schedule} overview={overview} now={now} projectName={projectName} pending={pending === schedule.scheduleId} locked={pending !== null}
          failure={failure?.scheduleId === schedule.scheduleId ? failure : null} onSave={save} onEdit={onEdit} onResults={onResults} />
      ))}
    </ul>
  );
}

function ScheduleRow({ schedule, overview, now, projectName, pending, locked, failure, onSave, onEdit, onResults }: {
  schedule: UserScheduleDto;
  overview: ExportsOverview;
  now: number;
  projectName: (projectId: string) => string;
  pending: boolean;
  /** A save of any row is on its way. */
  locked: boolean;
  failure: RowFailure | null;
  onSave: (input: ScheduleSave) => Promise<void>;
  onEdit: (schedule: UserScheduleDto) => void;
  onResults: (scheduleId: string) => void;
}) {
  const { t, locale } = useI18n();
  const id = useId();
  const { scheduleId, enabled, intervalSeconds, targetId, retainCount, retainDays, nextAt, lastResult, own, owner } = schedule;
  const { policy, busy, targets } = overview;
  const name = projectName(schedule.projectId);
  const state = scheduleState(schedule);
  const { icon: Icon, key, className: colour } = STATES[state.kind];
  const faults = policy.enabled ? policyFaults(schedule, overview) : [];
  /** Switching off is always allowed; anything else needs the operator's policy. */
  const startable = policy.enabled && faults.length === 0 && !busy;
  const ownerName = owner.kind === "account" ? owner.accountId : t(`exports.owner.${owner.kind}`);
  const every = t("exports.every", { interval: formatInterval(locale, intervalSeconds) });

  return (
    <li className="@container grid min-w-0 gap-3 px-3 py-3 sm:px-4" data-export-schedule={scheduleId} data-state={state.kind}>
      <div className="grid min-w-0 gap-x-4 gap-y-3 @2xl:grid-cols-[minmax(0,1.5fr)_minmax(0,1fr)_minmax(0,1fr)_auto] @2xl:items-start">
        <div className="min-w-0">
          <h3 className="font-medium wrap-anywhere">{name}</h3>
          <p className={cn("mt-0.5 flex items-center gap-1.5 text-sm font-medium", colour)}><Icon aria-hidden className="size-4 shrink-0" />{t(key)}</p>
          <p className="mt-1 text-xs text-muted-foreground">
            {every}{(targets.length > 1 || !targets.includes(targetId)) && ` · ${t("exports.to", { target: targetId })}`} · {t("exports.keeps", { count: retainCount, days: retainDays })}
          </p>
          {!own && <Badge variant="outline" className="mt-1.5 max-w-full" title={ownerName}><UserRound aria-hidden /><span className="truncate">{t("exports.ownerIs", { owner: ownerName })}</span></Badge>}
        </div>
        <dl className="grid grid-cols-2 gap-x-4 text-sm @2xl:contents">
          <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">{t("exports.next")}</dt>
            <dd>{nextAt !== null && enabled && policy.enabled ? <When at={nextAt} now={now} future /> : <span className="text-muted-foreground">{t("exports.noNext")}</span>}</dd>
          </div>
          <div className="min-w-0">
            <dt className="text-xs text-muted-foreground">{t("exports.last")}</dt>
            <dd>{lastResult ? <><ResultState state={lastResult.state} /><When className="block text-xs text-muted-foreground" at={lastResult.finishedAt ?? lastResult.dueAt} now={now} /></> : <span className="text-muted-foreground">{t("exports.noLast")}</span>}</dd>
          </div>
        </dl>
        <div className="flex flex-wrap items-center gap-2 @2xl:justify-end">
          <span className="flex items-center gap-2">
            <Switch checked={enabled} disabled={locked || busy || (!enabled && !startable)} aria-label={t("exports.switch", { project: name })} aria-describedby={!enabled && faults.length > 0 ? `${id}-faults` : undefined}
              onCheckedChange={next => void onSave(switched(schedule, next))} />
            <span aria-hidden className="w-6 text-xs text-muted-foreground">{pending ? <Busy /> : t(enabled ? "exports.on" : "exports.off")}</span>
          </span>
          <Button type="button" variant="outline" size="sm" aria-label={t("exports.resultsOf", { project: name })} onClick={() => onResults(scheduleId)}><History aria-hidden />{t("exports.results")}</Button>
          {policy.enabled && <Button type="button" variant="outline" size="sm" aria-label={t("exports.editOf", { project: name })} disabled={locked} onClick={() => onEdit(schedule)} data-export-edit={scheduleId}><Pencil aria-hidden />{t("exports.edit")}</Button>}
        </div>
      </div>

      {state.kind === "suspended" && (
        <Alert variant="warning" role="note" data-export-suspended={state.reason}>
          <CirclePause aria-hidden />
          <AlertTitle>{t(SUSPENSION_KEYS[state.reason].happened)}</AlertTitle>
          <AlertDescription className="grid justify-items-start gap-2">
            <span className="max-w-prose">{t(SUSPENSION_KEYS[state.reason].next)}</span>
            {startable && <Button type="button" size="sm" variant="outline" className="text-foreground" disabled={locked} onClick={() => void onSave(switched(schedule, true))}>{pending ? <Busy /> : <Play aria-hidden />}{t("exports.resume")}</Button>}
          </AlertDescription>
        </Alert>
      )}
      {state.kind === "attention" && policy.enabled && faults.length === 0 && (
        <p className="flex max-w-prose items-start gap-2 text-sm" data-export-attention={state.reason}>
          <TriangleAlert aria-hidden className="mt-0.5 size-4 shrink-0 text-warning-foreground" />
          {tooManyOn(schedule, overview) ? t("exports.tooManyOn", { limit: policy.maxSchedules }) : t(state.reason === "retention" ? "exports.why.retention" : RESULT_REASON_KEYS[state.reason])}
        </p>
      )}
      {faults.length > 0 && (
        <div id={`${id}-faults`} className="grid gap-1 text-sm" data-export-faults>
          <p className="font-medium">{t("exports.faults")}</p>
          <ul className="grid max-w-prose list-disc gap-0.5 pl-5 text-muted-foreground">
            {faults.map(fault => <li key={fault}>{t(FAULT_KEYS[fault], { target: targetId, interval: formatInterval(locale, policy.minIntervalSeconds), count: policy.retainCount, days: policy.retainDays })}</li>)}
          </ul>
        </div>
      )}
      {failure && (
        <Alert variant="destructive" data-export-failure><TriangleAlert aria-hidden />
          <AlertDescription className="grid justify-items-start gap-2">
            <span>{failure.message}</span>
            {failure.again && <Button type="button" size="sm" variant="outline" className="text-foreground" disabled={locked} onClick={() => void onSave(failure.again!)}>{t("exports.sendAgain")}</Button>}
          </AlertDescription></Alert>
      )}
    </li>
  );
}
