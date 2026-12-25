"use client";

import { CalendarClock, Download, Eye } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { FilterSelect } from "@/components/filter-select";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ViewEmpty, ViewFailed, ViewLoading, ViewStale } from "@/components/view-state";
import { Busy } from "@/features/configuration/section-parts";
import { useI18n } from "@/i18n/provider";
import type { UserExportResultDto } from "@/shared/contracts/user-backup-results";
import { downloadExport } from "./download-export";
import { ExportPreview } from "./export-preview";
import { contentRefused, RESULT_REASON_KEYS, type ExportsOverview } from "./exports-model";
import { ResultState } from "./result-state";
import { ExportsFailure, refusedForGood, type ExportsSession } from "./use-exports-session";
import { PLACES, useFocusPlace } from "./use-focus-place";
import { useResults } from "./use-results";
import { When } from "./when";

const EVERY = "all";

/** The results of one schedule or of all, newest first, with the files that are still there. */
export function ResultsList({ session, overview, names, scheduleId, onSchedule, onStale, revision, now, projectName, exportable }: {
  session: ExportsSession;
  overview: ExportsOverview;
  names: ReadonlyMap<string, string>;
  /** The one schedule shown; null for all. */
  scheduleId: string | null;
  onSchedule: (scheduleId: string | null) => void;
  /** The operator's rules are others than the ones on screen. */
  onStale: () => void;
  /** Changes when a schedule has a new result. */
  revision: string;
  now: number;
  projectName: (projectId: string) => string;
  /** The projects the session may export. */
  exportable: ReadonlySet<string>;
}) {
  const { t } = useI18n();
  const { schedules, policy } = overview;
  return (
    <div className="grid min-w-0 gap-3" data-export-results>
      {schedules.length > 1 && <div className="flex"><FilterSelect icon={CalendarClock} label={t("exports.schedule")} value={scheduleId ?? EVERY} options={[[EVERY, t("exports.allSchedules")], ...names]} onChange={value => onSchedule(value === EVERY ? null : value)} /></div>}
      {!policy.enabled && <p className="max-w-prose text-sm text-muted-foreground" data-export-files-off>{t("exports.results.off")}</p>}
      <Results key={scheduleId ?? EVERY} session={session} overview={overview} names={names} scheduleId={scheduleId} onStale={onStale} revision={revision} now={now} projectName={projectName} exportable={exportable} />
    </div>
  );
}

function Results({ session, overview, names, scheduleId, onStale, revision, now, projectName, exportable }: Omit<Parameters<typeof ResultsList>[0], "onSchedule">) {
  const { t, locale } = useI18n();
  const { value, failure, receivedAt, loading, refresh, older } = useResults(session, scheduleId, revision, [...exportable].sort().join(" "));
  const [opened, setOpened] = useState<UserExportResultDto | null>(null);
  /** The session lost what it had open. */
  const [withdrawn, setWithdrawn] = useState(false);
  // The content leaves the page in the same moment as the right to it, or the operator's leave.
  const preview = opened !== null && failure?.read !== "access" && contentRefused(opened, overview, exportable) === null ? opened : null;
  if (opened !== null && preview === null) { setOpened(null); setWithdrawn(true); }
  const [download, setDownload] = useState<{ executionId: string; failure: string | null } | null>(null);
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => reading.current?.abort(), []);
  const { keep } = useFocusPlace();
  const refused = useCallback(() => { refresh(); onStale(); }, [onStale, refresh]);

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
      if (refusedForGood(cause)) refused();
    }
  }, [refused, session]);

  const notice = withdrawn && <Alert variant="warning" data-export-withdrawn><AlertDescription>{t("exports.preview.withdrawn")}</AlertDescription></Alert>;
  const open = preview && <ExportPreview session={session} result={preview} projectName={projectName(preview.projectId)} onRefused={refused} onClose={() => setOpened(null)} />;
  if (!value) return <>{notice}{failure ? <ViewFailed title={t("exports.results.unread")} detail={failure.message} onRetry={refresh} /> : <ViewLoading shape="table" />}{open}</>;
  if (value.results.length === 0) return <>{notice}<ViewEmpty title={t("exports.results.none")} description={t("exports.results.noneHint")} />{open}</>;
  return <>
    {notice}
    <div className="grid min-w-0 gap-3" aria-busy={loading !== null || undefined}>
      {failure && <div className="grid gap-1"><ViewStale at={receivedAt} onRefresh={refresh} /><p className="text-xs text-muted-foreground">{failure.message}</p></div>}
      <ol className="min-w-0 divide-y rounded-lg border text-sm" aria-label={t("exports.results")}>
        {value.results.map(result => {
          const { executionId, state, reason, available, dueAt, projectId } = result;
          const schedule = overview.schedules.find(entry => entry.scheduleId === result.scheduleId);
          // A schedule may have exported another project before.
          const elsewhere = schedule?.projectId !== projectId;
          const name = elsewhere ? projectName(projectId) : names.get(result.scheduleId)!;
          const named = elsewhere || (scheduleId === null && overview.schedules.length > 1);
          const closed = available ? contentRefused(result, overview, exportable) : null;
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
                  {closed !== null && closed !== "off" && <p className="mt-0.5 max-w-prose text-muted-foreground">{t(`exports.results.${closed}`)}</p>}
                </div>
                {available && closed === null && (
                  <div className="flex flex-wrap gap-2">
                    <Button type="button" variant="outline" size="sm" aria-label={t("exports.previewOf", { project: name, time: when })} onClick={() => { setWithdrawn(false); setOpened(result); }}><Eye aria-hidden />{t("exports.preview")}</Button>
                    <Button type="button" variant="outline" size="sm" aria-label={t("exports.downloadOf", { project: name, time: when })} aria-disabled={saving || undefined} onClick={() => { if (!saving) { keep(`[data-export-result="${CSS.escape(executionId)}"] button`, PLACES.resultsTab); void save(executionId); } }}>{saving ? <Busy /> : <Download aria-hidden />}{t("exports.download")}</Button>
                  </div>
                )}
              </div>
              {download?.executionId === executionId && download.failure !== null && <Alert variant="destructive" className="mt-2"><AlertDescription>{download.failure}</AlertDescription></Alert>}
            </li>
          );
        })}
      </ol>
      {value.nextCursor !== null
        ? <Button type="button" variant="outline" size="sm" className="justify-self-center" aria-disabled={loading !== null || undefined} onClick={() => { if (loading === null) { keep(PLACES.older, PLACES.end); older(); } }} data-export-older>{loading === "older" && <Busy />}{t("exports.results.older")}</Button>
        : <p tabIndex={-1} className="text-center text-xs text-muted-foreground outline-none" data-export-end>{t("exports.results.end")}</p>}
    </div>
    {open}
  </>;
}
