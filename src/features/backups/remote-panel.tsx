"use client";

import { CircleAlert, CircleCheck, CloudOff, CloudUpload, Hourglass, Info, LoaderCircle, RotateCcw, type LucideIcon } from "lucide-react";
import { useState } from "react";

import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ViewFailed, ViewLoading } from "@/components/view-state";
import { Busy } from "@/features/configuration/section-parts";
import { formatUntil } from "@/features/exports/exports-model";
import { Disclosure, Figures } from "@/features/system/disclosure";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import type { TranslationKey } from "@/i18n/messages";
import { useI18n } from "@/i18n/provider";
import { countForm, reuploadable, type BackupOverview, type RemoteStatus, type Transfer } from "./backup-model";
import { TRANSFER_ERROR_KEYS } from "./backup-texts";
import { Command, CopyDate, State, useMoment } from "./parts";
import type { BackupsFailure } from "./use-backups-session";
import type { TransferRequest } from "./use-transfer-requests";

const REMOTE_OPTIONS = "--backup-remote-enabled --backup-remote-restic /usr/bin/restic --backup-remote-repository rest:https://HOST/PATH/ --backup-remote-repository-id REPOSITORY_ID --backup-remote-password-file FILE --backup-remote-credentials-file FILE";

const STATES = {
  pending: { icon: Hourglass, key: "backups.transfer.pending", className: "text-muted-foreground" },
  running: { icon: LoaderCircle, key: "backups.transfer.running", className: "text-foreground [&>svg]:animate-spin motion-reduce:[&>svg]:animate-none" },
  confirmed: { icon: CircleCheck, key: "backups.transfer.confirmed", className: "text-success-foreground" },
  failed: { icon: CircleAlert, key: "backups.transfer.failed", className: "text-destructive" },
} as const satisfies Record<Transfer["state"], { icon: LucideIcon; key: TranslationKey; className: string }>;

/** The encrypted transfer of the copies off this host. */
export function RemotePanel({ overview, remote, failure, now, requests, onSend, onRetry }: {
  overview: BackupOverview;
  remote: RemoteStatus | null;
  failure: BackupsFailure | null;
  now: number;
  requests: readonly TransferRequest[];
  /** A retry with its generation, or a re-upload with null. */
  onSend: (backupId: string, generation: number | null) => void;
  /** Reads the transfers again. */
  onRetry: () => void;
}) {
  const { t, locale } = useI18n();
  if (remote === null) return failure ? <ViewFailed title={t("backups.remote.unread")} detail={failure.message} onRetry={onRetry} /> : <ViewLoading shape="table" />;
  const allowed = overview.policy.networkActions.includes("create");
  if (!remote.enabled) return <SwitchedOff kept={remote.transfers.length > 0 || remote.pending > 0} />;
  const last = remote.lastConfirmed;
  return (
    <div className="grid min-w-0 gap-5" data-backup-remote>
      {failure && <p className="text-sm text-warning-foreground">{failure.message}</p>}
      <Figures items={[
        { label: t("backups.remote.last"), value: last ? <CopyDate at={last.dataAt} now={now} /> : t("backups.remote.nothing"), ...(last ? { note: t("backups.remote.confirmedAt", { when: new Date(last.confirmedAt).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }) }) } : {}) },
        { label: t("backups.remote.waiting"), value: remote.pending.toLocaleString(locale), ...(remote.error === "remote_limit" ? { note: t("backups.remote.full") } : {}) },
      ]} />
      {remote.transfers.length === 0 ? <p className="text-sm text-muted-foreground">{t("backups.remote.none")}</p> : (
        <ol className="min-w-0 divide-y rounded-lg border text-sm" aria-label={t("backups.remote.transfers")}>
          {remote.transfers.map(transfer => <TransferRow key={transfer.backupId} transfer={transfer} now={now} allowed={allowed} request={requests.find(({ backupId }) => backupId === transfer.backupId) ?? null} onSend={onSend} />)}
        </ol>
      )}
      {!allowed && remote.transfers.some(({ state }) => state === "failed") && <p className="max-w-prose text-sm text-muted-foreground">{t("backups.remote.notAllowed")}</p>}
      <Reupload overview={overview} remote={remote} allowed={allowed} requests={requests} onSend={onSend} />
      <p className="flex max-w-prose items-start gap-2 text-xs text-pretty text-muted-foreground"><Info aria-hidden className="mt-0.5 size-3.5 shrink-0" />{t("backups.remote.about")}</p>
      <div>
        <Disclosure title={t("backups.recover")}>
          <p className="max-w-prose text-sm">{t("backups.recover.what")}</p>
          <Command className="max-w-3xl" value={`restic restore ${last?.snapshotId ?? "SNAPSHOT_ID"} --target DIRECTORY --verify`} />
          <Command className="max-w-3xl" value="worktree-control backup restore DIRECTORY --confirm replace-entire-installation" />
        </Disclosure>
        <Disclosure title={t("backups.rebind")} className="border-b">
          <p className="max-w-prose text-sm">{t("backups.rebind.what")}</p>
          <Command className="max-w-3xl" value={`worktree-control backup remote rebind --from ${remote.destinationId ?? "DESTINATION_ID"} --target-config FILE --generation ${remote.rebindGeneration + 1}`} />
          {remote.archives.length > 0 && <p className="max-w-prose text-sm text-muted-foreground">{t("backups.rebind.archives", { count: remote.archives.length })}</p>}
        </Disclosure>
      </div>
    </div>
  );
}

function TransferRow({ transfer, now, allowed, request, onSend }: {
  transfer: Transfer;
  now: number;
  allowed: boolean;
  request: TransferRequest | null;
  onSend: (backupId: string, generation: number | null) => void;
}) {
  const { t, locale } = useI18n();
  const moment = useMoment();
  const { backupId, dataAt, sizeBytes, state, attempts, nextAt, confirmedAt, error, retryGeneration } = transfer;
  const { icon, key, className } = STATES[state];
  const later = state === "pending" && nextAt !== null ? formatUntil(locale, nextAt, now) : null;
  const sending = request?.phase === "sending";
  const retryable = allowed && (state === "failed" || (state === "pending" && later !== null && error !== null));
  const generation = request?.phase === "open" && request.generation !== null ? request.generation : retryGeneration + 1;
  return (
    <li className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2 px-3 py-2.5 sm:px-4" data-backup-transfer={backupId}>
      <div className="grid min-w-0 grow basis-64 gap-1">
        <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-1"><State icon={icon} className={className}>{t(key)}</State><CopyDate at={dataAt} now={now} /></div>
        <div className="flex min-w-0 flex-wrap items-center gap-x-3 text-xs text-muted-foreground tabular-nums">
          <span>{formatBytes(sizeBytes)}</span>
          {confirmedAt !== null && <span>{t("backups.remote.confirmedAt", { when: moment(confirmedAt) })}</span>}
          {state !== "confirmed" && attempts > 0 && <span>{t(`backups.transfer.attempts.${countForm(locale, attempts)}`, { count: attempts })}</span>}
          {later !== null && <span>{t("backups.transfer.next", { when: later })}</span>}
        </div>
        {error !== null && state !== "confirmed" && <p className="max-w-prose text-pretty">{t(TRANSFER_ERROR_KEYS[error])}</p>}
        {request?.message && state !== "confirmed" && <p role="alert" className="max-w-prose text-pretty text-destructive">{request.message}</p>}
      </div>
      {(retryable || (request !== null && request.phase !== "refused")) && (
        <Button type="button" variant="outline" size="sm" aria-disabled={sending || undefined} aria-label={t("backups.transfer.retryOf", { date: moment(dataAt) })} onClick={() => { if (!sending) onSend(backupId, generation); }}>
          {sending ? <Busy /> : <RotateCcw aria-hidden />}{t("backups.transfer.retry")}
        </Button>
      )}
    </li>
  );
}

/** After the move to another repository the older copies stay in the former one; one at a time can be sent to the new one. */
function Reupload({ overview, remote, allowed, requests, onSend }: {
  overview: BackupOverview;
  remote: RemoteStatus;
  allowed: boolean;
  requests: readonly TransferRequest[];
  onSend: (backupId: string, generation: number | null) => void;
}) {
  const { t } = useI18n();
  const moment = useMoment();
  const [chosen, setChosen] = useState("");
  const candidates = reuploadable(overview.copies, remote);
  if (!allowed || candidates.length === 0) return null;
  const copy = candidates.find(({ id }) => id === chosen) ?? candidates[0];
  const request = requests.find(({ backupId, generation }) => generation === null && backupId === copy.id) ?? null;
  const sending = request?.phase === "sending";
  return (
    <section aria-labelledby="backup-reupload" className="grid min-w-0 gap-2 rounded-lg border p-3 sm:p-4" data-backup-reupload>
      <h3 id="backup-reupload" className="text-sm font-medium">{t("backups.reupload")}</h3>
      <p className="max-w-prose text-sm text-muted-foreground">{t("backups.reupload.what")}</p>
      <div className="flex min-w-0 flex-wrap items-end gap-2">
        <div className="grid min-w-0 gap-1">
          <Label htmlFor="backup-reupload-copy" className="text-xs text-muted-foreground">{t("backups.reupload.copy")}</Label>
          <Select value={copy.id} onValueChange={setChosen}>
            <SelectTrigger id="backup-reupload-copy" className="max-w-full min-w-0"><SelectValue /></SelectTrigger>
            <SelectContent>{candidates.map(({ id, createdAt }) => <SelectItem key={id} value={id}>{moment(createdAt)}</SelectItem>)}</SelectContent>
          </Select>
        </div>
        <Button type="button" variant="outline" aria-disabled={sending || undefined} onClick={() => { if (!sending) onSend(copy.id, null); }} data-backup-reupload-send>{sending ? <Busy /> : <CloudUpload aria-hidden />}{t("backups.reupload.send")}</Button>
      </div>
      {request?.message && <p role="alert" className="max-w-prose text-sm text-destructive">{request.message}</p>}
    </section>
  );
}

function SwitchedOff({ kept }: { kept: boolean }) {
  const { t } = useI18n();
  return (
    <section aria-labelledby="backup-remote-off" className="grid min-w-0 gap-3 rounded-lg border p-4 sm:p-5" data-backup-remote-off>
      <div className="grid gap-1">
        <h2 id="backup-remote-off" className="flex items-center gap-2 font-semibold"><CloudOff aria-hidden className="size-4 text-muted-foreground" />{t("backups.remote.off")}</h2>
        <p className="max-w-prose text-sm text-muted-foreground">{t("backups.remote.offWhat")}</p>
        {kept && <p className="max-w-prose text-sm text-muted-foreground">{t("backups.remote.offKept")}</p>}
      </div>
      <p className="max-w-prose text-sm">{t("backups.remote.offHow")}</p>
      <Command className="max-w-3xl" value={REMOTE_OPTIONS} label={t("backups.copyOptions")} />
    </section>
  );
}
