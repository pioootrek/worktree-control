"use client";

import { Trash2, TriangleAlert } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { ViewEmpty, ViewFailed, ViewLoading } from "@/components/view-state";
import { Busy } from "@/features/configuration/section-parts";
import { ConfirmDialog } from "@/features/projects/confirm-dialog";
import { Disclosure, Figures } from "@/features/system/disclosure";
import { formatBytes } from "@/features/telemetry/telemetry-model";
import { useI18n } from "@/i18n/provider";
import type { UserBackupInput } from "@/shared/contracts/user-backup-operations";
import type { UserBackupResult } from "@/shared/contracts/user-backup-results";
import { ResultState } from "./result-state";
import { ExportsFailure, type ExportsSession } from "./use-exports-session";
import { useFocusPlace } from "./use-focus-place";

type Files = UserBackupResult<"user_export.recovery_list">;
type Preview = UserBackupResult<"user_export.recovery_preview">;
type Cleanup = UserBackupInput<"user_export.recovery_cleanup">;

const PAGE = 25;

/** Export files left in the targets, for whoever looks after the installation's space. Read once it is opened. */
export function FileRecovery({ session, notify, onDeleted }: { session: ExportsSession; notify: (message: string) => void; onDeleted: () => void }) {
  const { t } = useI18n();
  return (
    <Disclosure level="h2" title={t("exports.recovery.title")} className="border-b" data-export-recovery>
      <p className="max-w-prose text-sm text-muted-foreground">{t("exports.recovery.explain")}</p>
      <p className="max-w-prose text-sm text-muted-foreground">{t("exports.recovery.private")}</p>
      <RecoverableFiles session={session} notify={notify} onDeleted={onDeleted} />
    </Disclosure>
  );
}

/** Focuses the last action of a file, or once the file is gone the next file, or the title of the part. */
function focusFile(executionId: string) {
  const part = document.querySelector("[data-export-recovery]");
  const actions = [...(part?.querySelectorAll<HTMLElement>(`[data-export-file="${CSS.escape(executionId)}"] button`) ?? [])];
  (actions.at(-1) ?? part?.querySelector<HTMLElement>("[data-export-file] button") ?? part?.querySelector("button"))?.focus();
}

function RecoverableFiles({ session, notify, onDeleted }: Parameters<typeof FileRecovery>[0]) {
  const { t, locale } = useI18n();
  const [files, setFiles] = useState<Files | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [pending, setPending] = useState<string | null>(null);
  const [preview, setPreview] = useState<Preview | null>(null);
  const [confirming, setConfirming] = useState(false);
  /** What a file's preview or deletion was refused with, and the deletion whose outcome is open. */
  const [refused, setRefused] = useState<{ executionId: string; message: string; again: Cleanup | null } | null>(null);
  const alive = useRef<AbortController | null>(null);
  const { keep } = useFocusPlace();

  const read = useCallback(async (cursor: string | null) => {
    const signal = alive.current?.signal;
    setPending("list");
    setFailure(null);
    try {
      const first = () => session.read("user_export.recovery_list", { limit: PAGE }, signal);
      if (cursor === null) {
        const page = await first();
        if (!signal?.aborted) setFiles(page);
        return;
      }
      try {
        const page = await session.read("user_export.recovery_list", { limit: PAGE, cursor }, signal);
        if (!signal?.aborted) setFiles(current => ({ items: [...current?.items ?? [], ...page.items], nextCursor: page.nextCursor }));
      } catch (cause) {
        if (!(cause instanceof ExportsFailure) || cause.reason !== "invalid_cursor") throw cause;
        // The file the next page follows is gone, so the list starts anew.
        const page = await first();
        if (!signal?.aborted) setFiles(page);
      }
    } catch (cause) {
      if (signal?.aborted) return;
      if (!(cause instanceof ExportsFailure)) throw cause;
      setFailure(cause.message);
    } finally {
      if (!signal?.aborted) setPending(null);
    }
  }, [session]);
  useEffect(() => {
    alive.current = new AbortController();
    void Promise.resolve().then(() => read(null));
    return () => alive.current?.abort();
  }, [read]);

  const look = async (executionId: string) => {
    setPending(executionId);
    setRefused(null);
    try {
      setPreview(await session.read("user_export.recovery_preview", { executionId }));
      setConfirming(true);
    } catch (cause) {
      if (!(cause instanceof ExportsFailure)) throw cause;
      setRefused({ executionId, message: cause.message, again: null });
    } finally {
      setPending(null);
    }
  };
  const remove = async (input: Cleanup) => {
    setPending(input.executionId);
    setRefused(null);
    try {
      const { bytes } = await session.write("user_export.recovery_cleanup", input);
      notify(t("exports.recovery.deleted", { size: formatBytes(bytes) ?? "" }));
      setFiles(current => current && { ...current, items: current.items.filter(({ executionId }) => executionId !== input.executionId) });
      onDeleted();
    } catch (cause) {
      if (!(cause instanceof ExportsFailure)) throw cause;
      setRefused({ executionId: input.executionId, message: cause.message, again: cause.open ? input : null });
    } finally {
      setPending(null);
      requestAnimationFrame(() => { if (document.activeElement === document.body) focusFile(input.executionId); });
    }
  };

  const time = (at: string | null) => (at === null ? "—" : new Date(at).toLocaleString(locale, { dateStyle: "medium", timeStyle: "short" }));
  if (files === null) return failure === null ? <ViewLoading shape="table" /> : <ViewFailed title={t("exports.recovery.unread")} detail={failure} onRetry={() => void read(null)} />;
  if (files.items.length === 0 && files.nextCursor === null) return <ViewEmpty title={t("exports.recovery.none")} />;
  return (
    <div className="grid min-w-0 gap-3">
      <ul className="min-w-0 divide-y rounded-lg border text-sm" aria-label={t("exports.recovery.files")}>
        {files.items.map(({ executionId, state, dueAt, bytes }) => (
          <li key={executionId} className="grid min-w-0 gap-2 px-3 py-2.5 sm:px-4" data-export-file={executionId}>
            <div className="flex min-w-0 flex-wrap items-center gap-x-4 gap-y-2">
              <span className="min-w-0 grow basis-40"><span className="block font-medium tabular-nums">{time(dueAt)}</span><ResultState state={state} className="text-xs" /></span>
              <span className="font-mono text-xs tabular-nums">{formatBytes(bytes) ?? t("exports.recovery.unknownSize")}</span>
              <Button type="button" variant="outline" size="sm" disabled={pending !== null && pending !== executionId} aria-disabled={pending === executionId || undefined} aria-label={t("exports.recovery.reviewOf", { time: time(dueAt) })} onClick={() => { if (pending === null) void look(executionId); }}>{pending === executionId ? <Busy /> : <Trash2 aria-hidden />}{t("exports.recovery.review")}</Button>
            </div>
            {refused?.executionId === executionId && (
              <Alert variant="destructive"><TriangleAlert aria-hidden /><AlertDescription className="grid justify-items-start gap-2">
                <span>{refused.message}</span>
                {refused.again && <Button type="button" size="sm" variant="outline" className="text-foreground" disabled={pending !== null} onClick={() => void remove(refused.again!)}>{t("exports.sendAgain")}</Button>}
              </AlertDescription></Alert>
            )}
          </li>
        ))}
      </ul>
      {failure !== null && <Alert variant="destructive"><AlertDescription>{failure}</AlertDescription></Alert>}
      {files.nextCursor !== null && <Button type="button" variant="outline" size="sm" className="justify-self-center" disabled={pending !== null && pending !== "list"} aria-disabled={pending === "list" || undefined} data-export-files-more
        onClick={() => { if (pending !== null) return; keep("[data-export-files-more]", "[data-export-file]:last-child button"); void read(files.nextCursor); }}>{t("exports.recovery.more")}</Button>}
      <ConfirmDialog open={confirming} onOpenChange={setConfirming} title={t("exports.recovery.confirm")}
        description={t(preview?.eligible === false ? "exports.recovery.already" : "exports.recovery.confirmText")} confirmLabel={t("exports.recovery.delete")} disabled={preview?.eligible !== true}
        onCloseAutoFocus={event => { event.preventDefault(); if (preview) focusFile(preview.executionId); }}
        onConfirm={() => { if (preview) void remove({ executionId: preview.executionId, confirmation: preview.confirmation }); }}>
        {preview && (
          <div className="grid gap-3" data-export-file-preview>
            <Figures items={[
              { label: t("exports.recovery.size"), value: formatBytes(preview.bytes) }, { label: t("exports.recovery.due"), value: time(preview.dueAt) }, { label: t("exports.recovery.finished"), value: time(preview.finishedAt) },
            ]} />
            {preview.staging && <p className="text-sm text-muted-foreground">{t("exports.recovery.partial")}</p>}
          </div>
        )}
      </ConfirmDialog>
    </div>
  );
}
