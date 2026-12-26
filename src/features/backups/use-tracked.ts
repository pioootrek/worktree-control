"use client";

import { useCallback, useEffect, useMemo, useState } from "react";

import { RESTORE_CONFIRMATION } from "@/shared/contracts/backup-operations";
import type { BackupJobDto, RestoreJobDto } from "@/shared/contracts/backup-results";
import { repeatable, restoreEnded, slowing, working } from "./backup-model";
import type { Contact } from "./contact";
import { forgetRequest, maybeUnderWay, readRequest, requestKey, saveRequest, type RequestKind, type SavedRequest } from "./saved-request";
import { BackupsFailure, type BackupsSession } from "./use-backups-session";

interface Jobs { create: BackupJobDto; restore: RestoreJobDto }

/** One request from the click to its end. */
export type Tracked<K extends RequestKind> = { request: SavedRequest } & (
  | { phase: "sending" }
  /** An answer was lost. Only an accepted answer or the state of the request settles it, never a later refusal. */
  | { phase: "open" } & OpenRequest
  /** `contact`: what the last question about it told of the controller; `trouble` says why that is unclear. */
  | { phase: "accepted"; job: Jobs[K]; contact: Contact; trouble: string | null }
  | { phase: "refused"; message: string; reason: string | null }
);

/** A request whose outcome nobody knows yet. */
export interface OpenRequest {
  /**
   * `asking`: the controller is asked what became of it; `missing`: it has no record yet and may still be at work on it;
   * `absent`: it has none, and its time for that is over; `silent`: it does not answer; `unclear`: it does not say.
   */
  answer: "asking" | "missing" | "absent" | "silent" | "unclear";
  /** Why the controller does not say. */
  trouble: string | null;
  /** Why it refused to have the request repeated, which says nothing of the attempt before. */
  refusal: string | null;
  /** Its key answers for good that nobody knows. */
  spent: boolean;
}
const ASKED: OpenRequest = { answer: "asking", trouble: null, refusal: null, spent: false };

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

/** `open`: this or an earlier attempt under the key may have been accepted. */
type Outcome<K extends RequestKind> = { job: Jobs[K] } | { failure: BackupsFailure; open: boolean };
/** What is on its way, by its key: a view that opens again waits for the same answer instead of asking anew. */
const flights = new Map<string, Promise<Outcome<RequestKind>>>();

/** `repeated`: an earlier attempt under this key has an unknown outcome, which a refusal of this one does not settle. */
function launch(session: BackupsSession, kind: RequestKind, { key, copy }: SavedRequest, repeated: boolean): void {
  if (flights.has(key)) return;
  const answer = kind === "create" ? session.write("backup.create", {}, key) : session.write("backup.restore", { backupId: copy!.id, confirmation: RESTORE_CONFIRMATION }, key);
  flights.set(key, answer.then<Outcome<RequestKind>, Outcome<RequestKind>>(job => ({ job }), (cause: unknown) => {
    if (cause instanceof BackupsFailure) return { failure: cause, open: cause.open || repeated };
    throw cause;
  }).then(outcome => {
    // A definite refusal of the only attempt leaves nothing to ask about, also when no view waits for it any more.
    if ("failure" in outcome && !outcome.open) forgetRequest(window.sessionStorage, kind);
    return outcome;
  }).finally(() => { flights.delete(key); }));
}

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
    return request && (flights.has(request.key) ? { request, phase: "sending" } : { request, phase: "open", ...ASKED });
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
        if ("job" in outcome) return { request, phase: "accepted", job: outcome.job as Jobs[K], contact: "serving", trouble: null };
        const { failure: { open, reason, message } } = outcome;
        return outcome.open ? { request, phase: "open", ...ASKED, refusal: open ? null : message, spent: reason === SPENT_KEY } : { request, phase: "refused", message, reason };
      });
    });
    return () => { left = true; };
  }, [sending]);

  /** What the controller is asked: the request by its key while its outcome is open, then a restore by its ID. */
  const question = state === null ? null
    : state.phase === "open" && state.answer !== "absent" ? JSON.stringify({ request: kind, idempotencyKey: state.request.key })
      : state.phase === "accepted" && kind === "restore" && !restoreEnded(state.job as RestoreJobDto) ? JSON.stringify({ operationId: state.job.operationId }) : null;
  /** The request asked about by its key; the same one as long as only the answers about it change. */
  const request = state?.phase === "open" ? state.request : null;
  const spent = state?.phase === "open" && state.spent;
  const asked = useMemo(() => (request === null ? null : { request, spent }), [request, spent]);
  useEffect(() => {
    if (question === null) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: number | null = null;
    let attempt = 0;
    const ask = async () => {
      timer = null;
      // Nobody waits for the answer; the page asks when it is shown again.
      if (document.hidden) return;
      try {
        const { kind: _, ...job } = await session.read("backup.status", JSON.parse(question) as object, signal);
        if (signal.aborted) return;
        setState(current => current && { request: current.request, phase: "accepted", job: job as Jobs[K], contact: "serving", trouble: null });
      } catch (cause) {
        if (signal.aborted) return;
        if (!(cause instanceof BackupsFailure)) throw cause;
        if (asked !== null && cause.reason === "backup_not_found") {
          // No record: it may still check the copy, unless it stopped since or its time for that is over.
          const over = asked.spent || !maybeUnderWay(asked.request, Date.now());
          // Nothing to say of a request whose key has expired: the controller has none, and it cannot be repeated.
          const expired = over && !repeatable(asked.request, Date.now());
          if (expired) forgetRequest(window.sessionStorage, kind);
          setState(current => (current?.phase !== "open" ? current : expired ? null : { ...current, answer: over ? "absent" : "missing", trouble: null }));
          if (over) return;
        } else {
          const { contact, message } = cause;
          // Only a denied access has something to add; "not found" would speak of a copy and not of the request.
          const trouble = cause.read === "access" && cause.reason !== "backup_not_found" ? message : null;
          setState(current => {
            if (current?.phase === "accepted") return { ...current, contact, trouble };
            if (current?.phase !== "open") return current;
            return { ...current, answer: contact === "lost" || contact === "gateway" ? "silent" : contact === "unclear" ? "unclear" : current.answer === "missing" ? "missing" : "asking", trouble };
          });
        }
      }
      timer = window.setTimeout(ask, slowing(attempt++));
    };
    const shown = () => { if (!document.hidden && timer === null) { attempt = 0; timer = window.setTimeout(ask, 0); } };
    timer = window.setTimeout(ask, asked !== null ? 0 : slowing(0));
    document.addEventListener("visibilitychange", shown);
    return () => {
      controller.abort();
      if (timer !== null) window.clearTimeout(timer);
      document.removeEventListener("visibilitychange", shown);
    };
  }, [asked, kind, question, session]);

  // The list of requests is newer than the answer that accepted this one.
  const listed = kind === "create" && state?.phase === "accepted" ? jobs.find(({ operationId }) => operationId === state.job.operationId) : undefined;
  const tracked = listed && state?.phase === "accepted" ? { ...state, job: listed as Jobs[K] } : state;
  const made = kind === "create" && tracked?.phase === "accepted" && !working(tracked.job as BackupJobDto);
  useEffect(() => { if (made) forgetRequest(window.sessionStorage, kind); }, [kind, made]);

  const deliver = useCallback((request: SavedRequest, repeated: boolean) => {
    saveRequest(window.sessionStorage, kind, owner, request);
    launch(session, kind, request, repeated);
    setState({ request, phase: "sending" });
  }, [kind, owner, session]);
  const send = useCallback((request: SavedRequest) => deliver(request, false), [deliver]);
  const dismiss = useCallback(() => {
    forgetRequest(window.sessionStorage, kind);
    setState(null);
  }, [kind]);
  const open = state?.phase === "open" ? state : null;
  const repeat = useCallback(() => {
    if (open === null) return;
    const { request, answer, spent } = open;
    const now = Date.now();
    if (!repeatable(request, now)) dismiss();
    else if (!spent) deliver({ ...request, triedAt: now }, true);
    else if (answer === "absent") send({ ...request, key: requestKey(), sentAt: now, triedAt: now });
  }, [deliver, dismiss, open, send]);
  return { tracked, send, repeat, dismiss };
}
