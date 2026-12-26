"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import type { BackupResult } from "@/shared/contracts/backup-results";
import { BackupsFailure, type BackupsSession } from "./use-backups-session";

/** The check of one whole copy before a restore. */
export type CopyCheck = { backupId: string; startedAt: number } & (
  | { phase: "running" }
  | { phase: "passed"; result: BackupResult<"backup.preview"> }
  | { phase: "failed"; failure: BackupsFailure }
);

/**
 * The controller reads every file of a copy, which may take minutes: the check belongs to the view and not to the page
 * of the copy, so the user may go back to the list meanwhile. One runs at a time; another one ends it.
 */
export function useCheck(session: BackupsSession) {
  const [check, setCheck] = useState<CopyCheck | null>(null);
  const reading = useRef<AbortController | null>(null);
  useEffect(() => () => reading.current?.abort(), []);

  const start = useCallback(async (backupId: string) => {
    const controller = new AbortController();
    reading.current?.abort();
    reading.current = controller;
    const about = { backupId, startedAt: Date.now() };
    setCheck({ ...about, phase: "running" });
    try {
      const result = await session.read("backup.preview", { backupId }, controller.signal);
      if (!controller.signal.aborted) setCheck({ ...about, phase: "passed", result });
    } catch (cause) {
      if (controller.signal.aborted) return;
      if (!(cause instanceof BackupsFailure)) throw cause;
      setCheck({ ...about, phase: "failed", failure: cause });
    }
  }, [session]);
  const stop = useCallback(() => {
    reading.current?.abort();
    setCheck(null);
  }, []);
  return { check, start, stop };
}
