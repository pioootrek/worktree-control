"use client";

import { CalendarClock, Download, Eye } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { FilterSelect } from "@/components/filter-select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ViewEmpty, ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { formatInterval } from "@/features/backups/backup-model";
import { Busy } from "@/features/configuration/section-parts";
import { useI18n } from "@/i18n/provider";
import type { UserExportResultDto, UserScheduleDto } from "@/shared/contracts/user-backup-results";
import { downloadExport } from "./download-export";
import { ExportPreview } from "./export-preview";
import { RESULT_REASON_KEYS } from "./exports-model";
import { ResultState } from "./result-state";
import { ExportsFailure, type ExportsSession } from "./use-exports-session";
import { useResults } from "./use-results";
import { When } from "./when";

const EVERY = "all";

/** The results of one schedule or of all, newest first, with the files that are still there. */
export function ResultsList({ session, schedules, scheduleId, onSchedule, revision, now, projectName }: {
  session: ExportsSession;
  schedules: readonly UserScheduleDto[];
  /** The one schedule shown; null for all. */
  scheduleId: string | null;
  onSchedule: (scheduleId: string | null) => void;
  /** Changes when a schedule has a new result. */
  revision: string;
  now: number;
  projectName: (projectId: string) => string;
}) {
  const { t, locale } = useI18n();
  const options = schedules.map(schedule => [
    schedule.scheduleId, `${projectName(schedule.projectId)} · ${formatInterval(locale, schedule.intervalSeconds)}`,
  ] as const);
  return (
    <div className="grid min-w-0 gap-3" data-export-results>
      {schedules.length > 1 && <div className="flex"><FilterSelect icon={CalendarClock} label={t("exports.schedule")} value={scheduleId ?? EVERY} options={[[EVERY, t("exports.allSchedules")], ...options]} onChange={value => onSchedule(value === EVERY ? null : value)} /></div>}
      <Results key={scheduleId ?? EVERY} session={session} scheduleId={scheduleId} named={scheduleId === null && schedules.length > 1} revision={revision} now={now} projectName={projectName} />
    </div>
  );
}

function Results({ session, scheduleId, named, revision, now, projectName }: {
  session: ExportsSession;
  scheduleId: string | null;
  named: boolean;
  revision: string;
  now: number;
  projectName: (projectId: string) => string;
}) {
  const { t, locale } = useI18n();
  const { value, failure, receivedAt, loading, refresh, older } = useResults(session, scheduleId, revision);
  const [preview, setPreview] = useState<UserExportResultDto | null>(null);
  const [download, setDownload] = useState<{ executionId: string; failure: string | null } | null>(null);
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => reading.current?.abort(), []);

  const save = useCallback(async (executionId: string) => {
    const controller = new AbortController();
    reading.current?.abort();
    reading.current = controller;
    setDownload({ executionId, failure: null });
    try {
      downloadExport(await session.read("user_backup.artifact", { executionId }, controller.signal));
      setDownload(null);
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (!(cause instanceof ExportsFailure)) throw cause;
      setDownload({ executionId, failure: cause.message });
      if (cause.reason === "user_export_not_found") refresh();
    }
  }, [refresh, session]);

  if (!value) return failure ? <ViewFailed title={t("exports.results.unread")} detail={failure.message} onRetry={refresh} /> : <ViewLoading shape="table" />;
  if (value.results.length === 0) return <ViewEmpty title={t("exports.results.none")} description={t("exports.results.noneHint")} />;
  return (
    <div className="grid min-w-0 gap-3" aria-busy={loading !== null || undefined}>
      {failure && <div className="grid gap-1"><ViewStale at={receivedAt} onRefresh={refresh} /><p className="text-xs text-muted-foreground">{failure.message}</p></div>}
      <ol className="min-w-0 divide-y rounded-lg border text-sm" aria-label={t("exports.results")}>
        {value.results.map(result => {
          const { executionId, state, reason, available, dueAt, projectId } = result;
          const name = projectName(projectId);
          const when = new Date(dueAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" });
          const saving = download?.executionId === executionId && download.failure === null;
          return (
            <li key={executionId} className="@container min-w-0 px-3 py-2.5 sm:px-4" data-export-result={executionId}>
              <div className="grid min-w-0 gap-x-4 gap-y-2 @2xl:grid-cols-[9rem_minmax(0,1fr)_auto] @2xl:items-center">
                <When className="font-medium" at={dueAt} now={now} />
                <div className="min-w-0">
                  <p className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-0.5"><ResultState state={state} />{named && <span className="min-w-0 wrap-anywhere">{name}</span>}</p>
                  {reason !== null && <p className="mt-0.5 max-w-prose text-muted-foreground">{t(RESULT_REASON_KEYS[reason])}</p>}
                  {state === "succeeded" && !available && <p className="mt-0.5 text-muted-foreground">{t("exports.results.removed")}</p>}
                </div>
                {available && (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" size="sm" aria-label={t("exports.previewOf", { project: name, time: when })} onClick={() => setPreview(result)}><Eye aria-hidden />{t("exports.preview")}</Button>
                    <Button type="button" variant="outline" size="sm" aria-label={t("exports.downloadOf", { project: name, time: when })} disabled={saving} onClick={() => void save(executionId)}>{saving ? <Busy /> : <Download aria-hidden />}{t("exports.download")}</Button>
                  </div>
                )}
              </div>
              {download?.executionId === executionId && download.failure !== null && <Alert variant="destructive" className="mt-2"><AlertDescription>{download.failure}</AlertDescription></Alert>}
            </li>
          );
        })}
      </ol>
      {value.nextCursor !== null
        ? <Button type="button" variant="outline" size="sm" className="justify-self-center" disabled={loading !== null} onClick={older}>{loading === "older" && <Busy />}{t("exports.results.older")}</Button>
        : <p className="text-center text-xs text-muted-foreground">{t("exports.results.end")}</p>}
      {preview && <ExportPreview session={session} result={preview} projectName={projectName(preview.projectId)} onClose={() => setPreview(null)} />}
    </div>
  );
}
