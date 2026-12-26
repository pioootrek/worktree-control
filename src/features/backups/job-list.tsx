"use client";

import { ViewEmpty } from "@/components/view-state";
import { useI18n } from "@/i18n/provider";
import type { BackupJobDto } from "@/shared/contracts/backup-results";
import { formatElapsed, working } from "./backup-model";
import { jobFailureText } from "./backup-texts";
import { CopyDate, Elapsed, JobState } from "./parts";

/** The last requests for a copy, whoever or whatever asked, newest first. */
export function JobList({ jobs, now }: { jobs: readonly BackupJobDto[]; now: number }) {
  const { t, locale } = useI18n();
  if (jobs.length === 0) return <ViewEmpty title={t("backups.jobs.none")} description={t("backups.jobs.noneHint")} />;
  return (
    <div className="grid min-w-0 gap-3">
      <ol className="min-w-0 divide-y rounded-lg border text-sm" aria-label={t("backups.tab.requests")}>
        {jobs.map(job => {
          const failure = jobFailureText(job, t, locale);
          return (
            <li key={job.operationId} className="@container min-w-0 px-3 py-2.5 sm:px-4" data-backup-job={job.operationId}>
              <div className="grid min-w-0 gap-x-4 gap-y-1 @xl:grid-cols-[9rem_minmax(0,1fr)_auto] @xl:items-center">
                <JobState state={job.state} />
                <CopyDate at={job.createdAt} now={now} />
                <span className="text-xs text-muted-foreground tabular-nums">
                  {working(job) ? <Elapsed since={Date.parse(job.createdAt)} /> : job.finishedAt !== null && t("backups.jobs.took", { time: formatElapsed(Date.parse(job.finishedAt) - Date.parse(job.createdAt)) })}
                </span>
              </div>
              {failure !== null && <p className="mt-1 max-w-prose text-pretty">{failure}</p>}
            </li>
          );
        })}
      </ol>
      <p className="max-w-prose text-xs text-muted-foreground">{t("backups.jobs.about")}</p>
    </div>
  );
}
