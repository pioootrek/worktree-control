"use client";

import { AlertTriangle, LoaderCircle, RefreshCw, Trash2 } from "lucide-react";
import { useRef, useState } from "react";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { useI18n } from "@/i18n/provider";
import { systemFailureMessage } from "@/features/system/system-session";
import { bytes, storageParts, type StorageView } from "./resource-summary";
import { SizeChart } from "./size-chart";
import { SizeList } from "./size-list";

/**
 * One worktree's stored measurement and its two writes. Nothing here measures on its own: a scan runs only when the
 * user asks for it. The deletion names the worktree and the directory before it is sent, and its refusal or unknown
 * outcome stays in the open confirmation, where the same decision can be repeated. That decision is the request of the
 * moment the confirmation opened: a registration remapped meanwhile is refused, never deleted again under a new request.
 */
export function WorktreeStoragePanel({
  name,
  worktreePath,
  selected,
  blockedReason,
  readOnly,
  manageable = true,
  refresh,
  deleteCache,
  heading = "h3",
}: {
  /** The registration both writes address; another one may list the same worktree. */
  name: string;
  worktreePath: string;
  /** Null when the measurement was not released to this session. */
  selected: StorageView | null;
  blockedReason: string | null;
  readOnly: boolean;
  /** A hint of `storage:manage`; without it neither write is offered. */
  manageable?: boolean;
  refresh: (path: string) => Promise<void>;
  deleteCache: (path: string) => Promise<void>;
  /** `h5` inside a registration's own section. */
  heading?: "h3" | "h5";
}) {
  const { locale, t } = useI18n();
  const [operationError, setOperationError] = useState<string | null>(null);
  const [pending, setPending] = useState(false);
  const [deletePending, setDeletePending] = useState(false);
  const [deleteOpen, setDeleteOpen] = useState(false);
  const confirmed = useRef(deleteCache);

  const scanning = selected?.status === "pending" || selected?.status === "scanning";
  const deleteBlocked = scanning || blockedReason !== null;

  const requestRefresh = async () => {
    setOperationError(null);
    setPending(true);
    try {
      await refresh(worktreePath);
    } catch (cause) {
      setOperationError(systemFailureMessage(cause, t("projectManage.failure.failed")));
    } finally {
      setPending(false);
    }
  };

  const requestDelete = async () => {
    if (deleteBlocked || pending || deletePending || readOnly) return;
    setOperationError(null);
    setDeletePending(true);
    try {
      await confirmed.current(worktreePath);
      setDeleteOpen(false);
    } catch (cause) {
      setOperationError(systemFailureMessage(cause, t("projectManage.failure.failed")));
    } finally {
      setDeletePending(false);
    }
  };

  const failure = operationError
    ? <Alert variant="destructive" role="alert" data-storage-failure><AlertTriangle aria-hidden /><AlertDescription className="break-words">{operationError}</AlertDescription></Alert>
    : null;
  const blocked = deleteBlocked ? blockedReason ?? t("storage.waitBeforeDelete") : null;

  return (
    <div className="space-y-5" data-storage-panel={selected?.status ?? "unread"}>
      {deleteOpen ? null : failure}
      {manageable ? <div className="grid gap-2">
        <div className="flex flex-wrap gap-2">
          <Button variant="outline" onClick={() => void requestRefresh()} disabled={pending || deletePending || scanning || readOnly}>
            {pending || scanning ? <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden /> : <RefreshCw aria-hidden />}
            {t(selected && !selected.measuredAt ? "storage.measure" : "storage.refresh")}
          </Button>
          <AlertDialog open={deleteOpen} onOpenChange={next => { if (next) { setOperationError(null); confirmed.current = deleteCache; } setDeleteOpen(next); }}>
            <AlertDialogTrigger asChild>
              <Button variant="destructive" disabled={deleteBlocked || pending || deletePending || readOnly}><Trash2 aria-hidden />{t("storage.deleteNext")}</Button>
            </AlertDialogTrigger>
            <AlertDialogContent>
              <AlertDialogHeader>
                <AlertDialogTitle>{t("storage.deleteTitle")}</AlertDialogTitle>
                <AlertDialogDescription>{t("storage.deleteDescription", { project: name, worktree: worktreePath })}</AlertDialogDescription>
              </AlertDialogHeader>
              <p className="break-all rounded-md border bg-muted/50 p-2 font-mono text-xs" data-delete-target>{`${worktreePath}/.next`}</p>
              <ul className="grid list-disc gap-1 pl-4 text-sm" data-delete-effect>
                <li>{selected?.measuredAt && selected.nextBytes !== null
                  ? t("storage.deleteGain", { size: bytes(selected.nextBytes), time: new Date(selected.measuredAt).toLocaleString(locale) })
                  : t("storage.deleteGainUnknown")}</li>
                <li>{t("storage.deleteCost")}</li>
              </ul>
              {failure}
              {blocked ? <p className="text-sm text-muted-foreground">{blocked}</p> : null}
              <AlertDialogFooter>
                <AlertDialogCancel disabled={deletePending}>{t("common.cancel")}</AlertDialogCancel>
                <AlertDialogAction
                  variant="destructive"
                  disabled={deletePending || deleteBlocked || pending || readOnly}
                  onClick={(event) => { event.preventDefault(); void requestDelete(); }}
                >
                  {deletePending && <LoaderCircle className="animate-spin motion-reduce:animate-none" aria-hidden />}
                  {t("storage.confirmDelete")}
                </AlertDialogAction>
              </AlertDialogFooter>
            </AlertDialogContent>
          </AlertDialog>
        </div>
        {blocked ? <p className="text-xs text-muted-foreground">{blocked}</p> : null}
      </div> : null}
      {selected ? <StorageMeasurement selected={selected} scanning={scanning} heading={heading} /> : null}
    </div>
  );
}

function StorageMeasurement({ selected, scanning, heading: Heading }: { selected: StorageView; scanning: boolean; heading: "h3" | "h5" }) {
  const { locale, t } = useI18n();
  if (!selected.measuredAt) {
    if (scanning) return (
      <p role="status" className="flex items-center gap-2 text-sm text-muted-foreground">
        <LoaderCircle className="size-4 animate-spin motion-reduce:animate-none" aria-hidden />
        {t(selected.status === "scanning" ? "storage.scanning" : "storage.queued")}
      </p>
    );
    return selected.status === "unavailable"
      ? <p className="text-sm text-destructive">{t("storage.unavailable")}</p>
      : <p className="text-sm text-muted-foreground">{t("storage.unmeasured")}</p>;
  }

  const date = (value: string) => new Date(value).toLocaleString(locale);
  const names = { next: ".next", modules: "node_modules", other: t("storage.other") };
  const { history, topDirectories, totalBytes } = selected;
  const change = history.length > 1 ? history[history.length - 1].totalBytes - history[0].totalBytes : null;

  return (
    <>
      {scanning && <p role="status" className="text-xs text-muted-foreground">{t("storage.refreshingPrevious")}</p>}
      {selected.status === "unavailable" && (
        <p className="rounded-md border border-warning-foreground/25 bg-warning p-2 text-xs text-warning-foreground">{t("storage.showingPrevious")}</p>
      )}
      <div className="grid gap-3">
        <div className="flex flex-wrap items-baseline justify-between gap-x-3 gap-y-1">
          <p className="text-xs text-muted-foreground">{t("storage.total")} <span className="ml-1 font-mono text-lg text-foreground tabular-nums">{bytes(totalBytes)}</span></p>
          <p className="text-xs text-muted-foreground">{t("storage.measuredAt", { time: date(selected.measuredAt) })}</p>
        </div>
        <SizeList total={totalBytes ?? undefined} items={storageParts(selected).map(part => ({
          name: names[part.id], bytes: part.bytes, className: part.className,
          note: part.id === "next" && selected.nextCacheBytes ? t("storage.cachePart", { size: bytes(selected.nextCacheBytes) }) : undefined,
        }))} />
      </div>

      {history.length > 0 && (
        <div className="border-t pt-4">
          <Heading className="text-sm font-medium">{t("storage.history")}</Heading>
          <SizeChart className="mt-2 h-24" label={t("storage.historyDescription")} series={[
            { name: "total", values: history.map(point => point.totalBytes), className: "text-muted-foreground" },
            { name: "next", values: history.map(point => point.nextBytes), className: "text-primary" },
          ]} />
          <div className="mt-2 flex flex-wrap gap-x-4 gap-y-1 text-xs text-muted-foreground" aria-hidden>
            <span><span className="mr-1.5 inline-block h-0.5 w-3 bg-muted-foreground align-middle" />{t("storage.total")}</span>
            <span><span className="mr-1.5 inline-block h-0.5 w-3 bg-primary align-middle" />.next</span>
          </div>
          <p className="mt-1 text-xs text-muted-foreground">{change === null ? t("storage.firstMeasurement")
            : t("storage.change", { change: `${change < 0 ? "−" : "+"}${bytes(Math.abs(change))}`, time: date(history[0].measuredAt) })}</p>
          <ul className="sr-only">{history.map(point => <li key={point.measuredAt}>{date(point.measuredAt)}: {t("storage.total")} {bytes(point.totalBytes)}, .next {bytes(point.nextBytes)}</li>)}</ul>
        </div>
      )}

      <div className="border-t pt-4">
        <Heading className="mb-2 text-sm font-medium">{t("storage.largestDirectories")}</Heading>
        {topDirectories.length ? <SizeList items={topDirectories} /> : <p className="text-sm text-muted-foreground">{t("storage.noDirectories")}</p>}
      </div>
    </>
  );
}
