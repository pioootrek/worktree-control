"use client";

import { useCallback, useEffect, useState } from "react";

import { RESTORE_CONFIRMATION } from "@/shared/contracts/backup-operations";
import type { BackupJobDto, RestoreJobDto } from "@/shared/contracts/backup-results";
import { repeatable, restoreEnded, slowing, working } from "./backup-model";
import { forgetRequest, readRequest, requestKey, saveRequest, type RequestKind, type SavedRequest } from "./saved-request";
import { BackupsFailure, type BackupsSession } from "./use-backups-session";

interface Jobs { create: BackupJobDto; restore: RestoreJobDto }

/** One request from the click to its end. */
export type Tracked<K extends RequestKind> = { request: SavedRequest } & (
  | { phase: "sending" }
  /** The answer was lost. `asking`: the controller is asked what became of it; `silent`: it does not answer; `absent`: it never accepted the request. */
  | { phase: "open"; answer: "asking" | "silent" | "absent"; /** Its key answers for good that nobody knows. */ spent: boolean }
  /** `silent`: the controller does not answer any more. */
  | { phase: "accepted"; job: Jobs[K]; silent: boolean }
  | { phase: "refused"; message: string; reason: string | null }
);

export interface Tracking<K extends RequestKind> {
  tracked: Tracked<K> | null;
  /** A new decision, under a key of its own. */
  send: (request: SavedRequest) => void;
  /**
   * Sends the request on the page again under the key it has, for as long as nobody knows what became of it: the
   * controller answers a known key with its first answer, whatever happened since. One that stopped while it handled the
   * request says so under that key from then on: once it has no record of the request either, a new key is needed.
   */
  repeat: () => void;
  /** Takes the request off the page and out of the tab. */
  dismiss: () => void;
}

type Outcome<K extends RequestKind> = { job: Jobs[K] } | { failure: BackupsFailure };
/** What is on its way, by its key: a view that opens again waits for the same answer instead of asking anew. */
const flights = new Map<string, Promise<Outcome<RequestKind>>>();

function launch(session: BackupsSession, kind: RequestKind, { key, copy }: SavedRequest): void {
  if (flights.has(key)) return;
  const answer = kind === "create" ? session.write("backup.create", {}, key) : session.write("backup.restore", { backupId: copy!.id, confirmation: RESTORE_CONFIRMATION }, key);
  flights.set(key, answer.then<Outcome<RequestKind>, Outcome<RequestKind>>(job => ({ job }), (cause: unknown) => {
    if (cause instanceof BackupsFailure) return { failure: cause };
    throw cause;
  }).then(outcome => {
    // A definite refusal leaves nothing to ask about, also when no view waits for it any more.
    if ("failure" in outcome && !outcome.failure.open) forgetRequest(window.sessionStorage, kind);
    return outcome;
  }).finally(() => { flights.delete(key); }));
}

/** The controller was asked for a request it may have accepted a moment ago: one answer that it has none proves nothing yet. */
const ABSENT_AFTER = 2;
/** The answer to a key whose request was being handled when the controller stopped. */
export const SPENT_KEY = "previous_attempt_outcome_unknown";

/**
 * Sends one create or restore under a key of its own and follows it until its end. The key stays in the tab until then,
 * so that a lost answer or a reload is settled by asking for the request and never by sending a second one. The end of a
 * copy comes with `jobs`, which the view reads anyway; a restore is asked about on its own.
 */
export function useTracked<K extends RequestKind>(session: BackupsSession, kind: K, owner: string, jobs: readonly BackupJobDto[] = []): Tracking<K> {
  const [state, setState] = useState<Tracked<K> | null>(() => {
    const request = readRequest(window.sessionStorage, kind, owner);
    return request && (flights.has(request.key) ? { request, phase: "sending" } : { request, phase: "open", answer: "asking", spent: false });
  });

  const sending = state?.phase === "sending" ? state.request.key : null;
  useEffect(() => {
    if (sending === null) return;
    let left = false;
    void flights.get(sending)?.then(outcome => {
      if (left) return;
      setState(current => {
        if (current?.request.key !== sending) return current;
        const { request } = current;
        if ("job" in outcome) return { request, phase: "accepted", job: outcome.job as Jobs[K], silent: false };
        const { open, reason, message } = outcome.failure;
        return open ? { request, phase: "open", answer: "asking", spent: reason === SPENT_KEY } : { request, phase: "refused", message, reason };
      });
    });
    return () => { left = true; };
  }, [sending]);

  /** What the controller is asked: the request by its key while its outcome is open, then a restore by its ID. */
  const question = state === null ? null
    : state.phase === "open" && state.answer !== "absent" ? JSON.stringify({ request: kind, idempotencyKey: state.request.key })
      : state.phase === "accepted" && kind === "restore" && !restoreEnded(state.job as RestoreJobDto) ? JSON.stringify({ operationId: state.job.operationId }) : null;
  const byKey = state?.phase === "open";
  useEffect(() => {
    if (question === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | null = null;
    let attempt = 0;
    let missing = 0;
    const ask = async () => {
      timer = null;
      // Nobody waits for the answer; the page asks when it is shown again.
      if (document.hidden) return;
      try {
        const { kind: _, ...job } = await session.read("backup.status", JSON.parse(question) as object, signal);
        if (signal.aborted) return;
        setState(current => current && { request: current.request, phase: "accepted", job: job as Jobs[K], silent: false });
      } catch (cause) {
        if (signal.aborted) return;
        if (!(cause instanceof BackupsFailure)) throw cause;
        const unknown = cause.reason === "backup_not_found";
        if (byKey && unknown && ++missing >= ABSENT_AFTER) {
          // Nothing to say of a request whose key has expired: the controller has none, and it cannot be repeated.
          const kept = readRequest(window.sessionStorage, kind, owner);
          if (kept && !repeatable(kept, Date.now())) forgetRequest(window.sessionStorage, kind);
          setState(current => (current?.phase !== "open" ? current : repeatable(current.request, Date.now()) ? { ...current, answer: "absent" } : null));
          return;
        }
        setState(current => (current === null || unknown ? current : current.phase === "open" ? { ...current, answer: "silent" } : current.phase === "accepted" ? { ...current, silent: true } : current));
      }
      timer = window.setTimeout(ask, slowing(attempt++));
    };
    const shown = () => { if (!document.hidden && timer === null) { attempt = 0; timer = window.setTimeout(ask, 0); } };
    timer = window.setTimeout(ask, byKey ? 0 : slowing(0));
    document.addEventListener("visibilitychange", shown);
    return () => {
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [byKey, kind, owner, question, session]);

  // The list of requests is newer than the answer that accepted this one.
  const listed = kind === "create" && state?.phase === "accepted" ? jobs.find(({ operationId }) => operationId === state.job.operationId) : undefined;
  const tracked = listed && state?.phase === "accepted" ? { ...state, job: listed as Jobs[K] } : state;
  const made = kind === "create" && tracked?.phase === "accepted" && !working(tracked.job as BackupJobDto);
  useEffect(() => { if (made) forgetRequest(window.sessionStorage, kind); }, [kind, made]);

  const send = useCallback((request: SavedRequest) => {
    saveRequest(window.sessionStorage, kind, owner, request);
    launch(session, kind, request);
    setState({ request, phase: "sending" });
  }, [kind, owner, session]);
  const dismiss = useCallback(() => {
    forgetRequest(window.sessionStorage, kind);
    setState(null);
  }, [kind]);
  const open = state?.phase === "open" ? state : null;
  const repeat = useCallback(() => {
    if (open === null) return;
    const { request, answer, spent } = open;
    if (!repeatable(request, Date.now())) dismiss();
    else if (!spent) send(request);
    else if (answer === "absent") send({ ...request, key: requestKey(), sentAt: Date.now() });
  }, [dismiss, open, send]);
  return { tracked, send, repeat, dismiss };
}
