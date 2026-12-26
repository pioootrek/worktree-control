"use client";

import { useCallback, useMemo, useState } from "react";

import { useI18n } from "@/i18n/provider";
import { settles, type RemoteStatus } from "./backup-model";
import { requestKey } from "./saved-request";
import { SPENT_KEY } from "./use-tracked";
import { BackupsFailure, type BackupsSession } from "./use-backups-session";

/** A re-upload or a retry the user asked for. */
export interface TransferRequest {
  key: string;
  backupId: string;
  /** The generation a retry asks for; null for a re-upload. */
  generation: number | null;
  /** `open`: an answer was lost. Only an accepted answer or a read of the transfers settles it, never a later refusal; until then it is repeated under its key. */
  phase: "sending" | "open" | "refused";
  message: string | null;
  /** Why its repeat was refused, and when, on the clock of `performance.now()`: a read of the transfers sent after that shows whether the attempt before was accepted. */
  refusal: { message: string; at: number } | null;
}

/** Sends re-uploads and retries, at most one per copy, and forgets each as soon as the transfers show that it was accepted. */
export function useTransferRequests(session: BackupsSession, remote: RemoteStatus | null, remoteAskedAt: number, refresh: () => void) {
  const { t } = useI18n();
  const [sent, setSent] = useState<readonly TransferRequest[]>([]);
  // The controller records a transfer at once, unlike a restore: what a read sent after the refusal does not show was not accepted.
  const requests = useMemo(() => sent.filter(request => request.phase !== "open" || !settles(remote, request)).map((request): TransferRequest =>
    (request.phase === "open" && request.refusal !== null && remoteAskedAt >= request.refusal.at ? { ...request, phase: "refused", message: request.refusal.message } : request)), [remote, remoteAskedAt, sent]);
  const send = useCallback(async (backupId: string, generation: number | null): Promise<boolean> => {
    const put = (request: TransferRequest | null) => setSent(current => [...current.filter(entry => entry.backupId !== backupId), ...(request ? [request] : [])]);
    const before = requests.find(entry => entry.phase === "open" && entry.backupId === backupId && entry.generation === generation);
    const key = before?.key ?? requestKey();
    put({ key, backupId, generation, phase: "sending", message: null, refusal: null });
    try {
      if (generation === null) await session.write("backup.remote_reupload", { backupId }, key);
      else await session.write("backup.remote_retry", { backupId, generation }, key);
      put(null);
      return true;
    } catch (cause) {
      if (!(cause instanceof BackupsFailure)) throw cause;
      const message = !cause.open && generation === null && cause.reason === "backup_not_found" ? t("backups.reason.notInFormer") : cause.message;
      const repeated = !cause.open && before !== undefined;
      // Repeating a transfer is harmless: its generation, and not its key, keeps it from starting twice.
      put({ key: cause.reason === SPENT_KEY ? requestKey() : key, backupId, generation, phase: cause.open || repeated ? "open" : "refused",
        message: repeated ? t("backups.open.refused", { reason: message }) : message, refusal: repeated ? { message, at: performance.now() } : null });
      return false;
    } finally {
      refresh();
    }
  }, [refresh, requests, session, t]);
  return { requests, send };
}
