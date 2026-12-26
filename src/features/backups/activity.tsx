"use client";

import { ArrowRight, CircleCheck, CircleHelp, CloudUpload, Hourglass, LoaderCircle, RotateCcw, TriangleAlert, X, type LucideIcon } from "lucide-react";
import type { ReactNode } from "react";

import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { cn } from "@/lib/utils";
import type { BackupJobDto } from "@/shared/contracts/backup-results";
import { formatElapsed, lastDuration, restoreEnded, sending, working, type BackupOverview, type RemoteStatus } from "./backup-model";
import { jobFailureText } from "./backup-texts";
import { Elapsed, useMoment } from "./parts";
import type { CopyCheck } from "./use-check";
import type { Tracking } from "./use-tracked";

/** What goes on, and what became of what the user asked for. The region is always there, so that a change in it is announced. */
export function Activity({ overview, remote, now, creation, restoration, check, checked, onOpenCheck, onOpenRestore }: {
  overview: BackupOverview | null;
  remote: RemoteStatus | null;
  now: number;
  creation: Tracking<"create">;
  /** Left out while its own page is open. */
  restoration: Tracking<"restore"> | null;
  check: CopyCheck | null;
  /** The date of the copy that is being checked. */
  checked: string | null;
  onOpenCheck: () => void;
  onOpenRestore: () => void;
}) {
  const { t } = useI18n();
  const moment = useMoment();
  const operations = overview?.operations ?? [];
  const made = creation.tracked;
  const own = made?.phase === "accepted" ? made.job : null;
  const jobs = [...(own && working(own) ? [own] : []), ...operations.filter(job => working(job) && job.operationId !== own?.operationId)];
  const usual = lastDuration(operations);
  const uploads = remote?.enabled ? remote.transfers.filter(transfer => sending(transfer, now)) : [];
  const restore = restoration?.tracked ?? null;
  const again = <Button type="button" variant="outline" size="sm" className="h-auto min-h-7 max-w-full shrink whitespace-normal" onClick={creation.repeat}><RotateCcw aria-hidden />{t("backups.sendAgain")}</Button>;
  const close = (tracking: Pick<Tracking<"create">, "dismiss">) => <Button type="button" variant="ghost" size="icon-sm" aria-label={t("backups.dismiss")} title={t("backups.dismiss")} onClick={tracking.dismiss}><X aria-hidden /></Button>;
  const show = <Button type="button" variant="outline" size="sm" onClick={onOpenRestore}>{t("backups.restore.show")}<ArrowRight aria-hidden /></Button>;

  return (
    <div role="status" className="grid min-w-0 gap-2 not-empty:mt-4" data-backup-activity>
      {made?.phase === "sending" && <Line id="create" icon={LoaderCircle} spin title={t("backups.create.sending")} aside={<Elapsed since={made.request.sentAt} />} />}
      {made?.phase === "open" && (made.answer === "absent"
        ? <Line id="create" icon={CircleHelp} tone="attention" title={t("backups.create.absent")} detail={t("backups.create.absentHint")} aside={<>{again}{close(creation)}</>} />
        : <Line id="create" icon={CircleHelp} tone="attention" title={t("backups.create.open")} detail={t(made.answer === "silent" ? "backups.open.silent" : "backups.open.asking")} aside={made.spent ? undefined : again} />)}
      {made?.phase === "refused" && <Line id="create" icon={TriangleAlert} tone="problem" title={t("backups.create.refused")} detail={made.message} aside={close(creation)} />}
      {own && !working(own) && <Made job={own} aside={close(creation)} />}

      {jobs.map(job => (
        <Line key={job.operationId} id="job" icon={job.state === "queued" ? Hourglass : LoaderCircle} spin={job.state === "running"} title={t(job.state === "queued" ? "backups.job.queued" : "backups.job.running")}
          detail={usual === null ? undefined : t("backups.job.usual", { time: formatElapsed(usual) })} aside={<Elapsed since={Date.parse(job.createdAt)} />} />
      ))}
      {uploads.map(({ backupId, dataAt }) => <Line key={backupId} id="upload" icon={CloudUpload} title={t("backups.upload.running", { date: moment(dataAt) })} />)}

      {check?.phase === "running" && <Line id="check" icon={LoaderCircle} spin title={t("backups.check.running", { date: moment(checked) })} aside={<><Elapsed since={check.startedAt} /><Button type="button" variant="outline" size="sm" onClick={onOpenCheck}>{t("backups.restore.show")}<ArrowRight aria-hidden /></Button></>} />}
      {check?.phase === "passed" && <Line id="check" icon={CircleCheck} tone="good" title={t("backups.check.passed", { date: moment(checked) })} aside={<Button type="button" variant="outline" size="sm" onClick={onOpenCheck}>{t("backups.check.continue")}<ArrowRight aria-hidden /></Button>} />}
      {check?.phase === "failed" && <Line id="check" icon={TriangleAlert} tone="problem" title={t("backups.check.failed", { date: moment(checked) })} detail={check.failure.message} aside={<Button type="button" variant="outline" size="sm" onClick={onOpenCheck}>{t("backups.restore.show")}<ArrowRight aria-hidden /></Button>} />}

      {restoration && restore?.phase === "sending" && <Line id="restore" icon={LoaderCircle} spin title={t("backups.restore.sending", { date: moment(restore.request.copy!.createdAt) })} aside={<><Elapsed since={restore.request.sentAt} />{show}</>} />}
      {restoration && restore?.phase === "open" && <Line id="restore" icon={CircleHelp} tone="attention" title={t(restore.answer === "absent" ? "backups.restore.absent" : "backups.restore.open")} detail={t(restore.answer === "absent" ? "backups.restore.absentHint" : "backups.open.asking")} aside={<>{show}{restore.answer === "absent" && close(restoration)}</>} />}
      {restoration && restore?.phase === "refused" && <Line id="restore" icon={TriangleAlert} tone="problem" title={t("backups.restore.refused")} detail={restore.message} aside={close(restoration)} />}
      {restoration && restore?.phase === "accepted" && restoreEnded(restore.job) && (
        <Line id="restore" icon={restore.job.state === "verified" ? CircleCheck : TriangleAlert} tone={restore.job.state === "verified" ? "good" : "problem"}
          title={t(restore.job.state === "verified" ? "backups.restore.verified" : restore.job.state === "failed" ? "backups.restore.failed" : "backups.restore.interrupted", { date: moment(restore.request.copy!.createdAt) })}
          detail={t(restore.job.state === "verified" ? "backups.restore.verifiedHint" : restore.job.state === "failed" ? "backups.restore.failedHint" : "backups.restore.interruptedHint")} aside={close(restoration)} />
      )}
    </div>
  );
}

function Made({ job, aside }: { job: BackupJobDto; aside: ReactNode }) {
  const { t, locale } = useI18n();
  return job.state === "succeeded"
    ? <Line id="create" icon={CircleCheck} tone="good" title={t("backups.create.made")} detail={job.finishedAt === null ? undefined : t("backups.create.madeIn", { time: formatElapsed(Date.parse(job.finishedAt) - Date.parse(job.createdAt)) })} aside={aside} />
    : <Line id="create" icon={TriangleAlert} tone="problem" title={t("backups.create.failed")} detail={jobFailureText(job, t, locale) ?? t("backups.error.interrupted")} aside={aside} />;
}

const TONES = {
  idle: "border-border bg-card [&>svg]:text-muted-foreground", good: "border-success-foreground/25 bg-success [&>svg]:text-success-foreground",
  attention: "border-warning-foreground/25 bg-warning [&>svg]:text-warning-foreground", problem: "border-destructive/40 bg-card [&>svg]:text-destructive",
} as const;

export function Line({ id, icon: Icon, spin = false, tone = "idle", title, detail, aside }: {
  id: string;
  icon: LucideIcon;
  spin?: boolean;
  tone?: keyof typeof TONES;
  title: string;
  detail?: ReactNode;
  aside?: ReactNode;
}) {
  return (
    <div className={cn("flex min-w-0 flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border px-3 py-2 text-sm", TONES[tone])} data-backup-line={id} data-tone={tone}>
      <Icon aria-hidden className={cn("size-4 shrink-0", spin && "animate-spin motion-reduce:animate-none")} />
      <div className="min-w-0 grow basis-48">
        <p className="font-medium text-pretty">{title}</p>
        {detail && <p className="max-w-prose text-pretty text-muted-foreground">{detail}</p>}
      </div>
      {aside && <div className="flex max-w-full min-w-0 flex-wrap items-center gap-2">{aside}</div>}
    </div>
  );
}
