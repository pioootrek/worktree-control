"use client";

import { useCallback, useEffect, useRef, useState } from "react";

import { randomKey } from "@/features/projects/project-management-model";
import { useI18n } from "@/i18n/provider";
import type { ProjectWorker } from "@/shared/contracts/remote-results";
import { readStep, saveStep, type SentRegistration, type Step, type TabStorage } from "./saved-steps";
import type { ObserveWorkers } from "./use-workers";
import { WorkersFailure, type WorkersSession } from "./use-workers-session";
import { setupOnceListed, showsRegistered, type RegisterInput, type SetupReason, type WorkerDraft } from "./worker-model";
import { registrationFailureText } from "./worker-texts";

type FormStep = Extract<Step, { kind: "form" }>;
type Outcome = { accepted: true } | { accepted: false; failure: WorkersFailure };
/** The browser may refuse it, so it is asked for where that is caught. */
const tab = (): TabStorage => window.sessionStorage;
/** What is on its way, by its key: a view that opens again waits for the same answer instead of asking anew. */
const flights = new Map<string, Promise<Outcome>>();
/** The controller stopped while it handled the request and says so under that key from then on. */
const SPENT_KEY = "previous_attempt_outcome_unknown";
/** After a lost answer these say nothing of the first attempt: the controller decides them before it looks for the key. */
const UNDECIDED = new Set(["session", "freshLogin", "access", "retryable", "failed"]);

export interface Registration {
  /** Null while the list is shown. */
  step: Step | null;
  /** When the registration behind the step was accepted; 0 when any list will do. */
  began: number;
  sending: boolean;
  /** The outcome of the registration in the form is open: only the same one can be sent again. */
  open: boolean;
  failure: WorkersFailure | null;
  edit: (editing: string | null, draft: WorkerDraft) => void;
  change: (draft: WorkerDraft) => void;
  send: (input: RegisterInput, reason: SetupReason | null) => void;
  /** Sends the open one again under the key it has. */
  repeat: () => void;
  showSetup: (worker: ProjectWorker) => void;
  close: () => void;
  /** Takes every answer about the workers, with the moment it was asked for. */
  observe: ObserveWorkers;
}

/**
 * Where the user is with a worker of the project: its form, one registration from the click to its outcome, and what is
 * left to do on the other machine. The step is kept in the tab. An answer that was lost is settled by the same request
 * under the same key, or by the list, once it shows what was asked for.
 */
export function useRegistration({ session, owner, projectId, workers, onAccepted, onOpen }: {
  session: WorkersSession;
  owner: string;
  projectId: string;
  workers: readonly ProjectWorker[];
  onAccepted: (sent: SentRegistration) => void;
  /** An answer was lost, which a new read of the list may settle. */
  onOpen: () => void;
}): Registration {
  const { t } = useI18n();
  const [kept] = useState(() => readStep(tab, owner, projectId));
  const refusal = kept?.kind === "form" ? kept.refusal : null;
  const [step, setStep] = useState<Step | null>(() => (kept?.kind === "form" ? { ...kept, refusal: null } : kept));
  const [began, setBegan] = useState(0);
  const [flight, setFlight] = useState<Promise<Outcome> | null>(() => (step?.kind === "form" && step.sent !== null ? flights.get(step.sent.key) ?? null : null));
  /** At first the refusal that came while this view was closed. */
  const [failure, setFailure] = useState<WorkersFailure | null>(() => (refusal === null ? null : new WorkersFailure(registrationFailureText(refusal.kind, refusal.reason, t), { write: refusal.kind, reason: refusal.reason })));
  /** Since when nobody knows the outcome of what was sent; a reload cut its answer off. */
  const [openSince, setOpenSince] = useState<number | null>(() => (step?.kind === "form" && step.sent !== null && flight === null ? Date.now() : null));
  const told = useRef({ onAccepted, onOpen });
  useEffect(() => { told.current = { onAccepted, onOpen }; }, [onAccepted, onOpen]);

  // It is told once.
  useEffect(() => { if (kept?.kind === "form" && kept.refusal !== null) saveStep(tab, owner, projectId, { ...kept, refusal: null }); }, [kept, owner, projectId]);

  const put = useCallback((next: Step | null) => {
    saveStep(tab, owner, projectId, next);
    setStep(next);
  }, [owner, projectId]);
  const settle = useCallback((sent: SentRegistration, reason = sent.reason) => {
    setOpenSince(null);
    setFailure(null);
    setBegan(Date.now());
    put(reason === null ? null : { kind: "setup", workerId: sent.input.workerId, reason });
    told.current.onAccepted(sent);
  }, [put]);

  const launch = useCallback((form: FormStep, sent: SentRegistration, earlier: boolean) => {
    const save = (next: Step | null) => saveStep(tab, owner, projectId, next);
    put({ ...form, sent });
    setFailure(null);
    const answer = session.register(sent.input, sent.key).then<Outcome, Outcome>(() => {
      // Also when no view waits for it any more.
      save(sent.reason === null ? null : { kind: "setup", workerId: sent.input.workerId, reason: sent.reason });
      return { accepted: true };
    }, (cause: unknown) => {
      if (!(cause instanceof WorkersFailure)) throw cause;
      if (!cause.open && !(earlier && UNDECIDED.has(cause.write!))) save({ ...form, sent: null, refusal: cause.write === null || cause.write === "session" ? null : { kind: cause.write, reason: cause.reason } });
      return { accepted: false, failure: cause };
    }).finally(() => { flights.delete(sent.key); });
    flights.set(sent.key, answer);
    setFlight(answer);
  }, [owner, projectId, put, session]);

  const form = step?.kind === "form" ? step : null;
  const latest = useRef({ step, flight, openSince });
  useEffect(() => { latest.current = { step, flight, openSince }; }, [flight, openSince, step]);
  useEffect(() => {
    if (flight === null) return;
    let left = false;
    void flight.then(outcome => {
      const { step: current, openSince: since } = latest.current;
      if (left) return;
      setFlight(null);
      if (current?.kind !== "form" || current.sent === null) return;
      if (outcome.accepted) { settle(current.sent); return; }
      const { failure: cause } = outcome;
      setFailure(cause);
      if (cause.open || (since !== null && UNDECIDED.has(cause.write!))) {
        setOpenSince(since ?? Date.now());
        // A registration states what should be, so it is safe to send anew once its key is of no use.
        if (cause.reason === SPENT_KEY) put({ ...current, sent: { ...current.sent, key: randomKey() } });
        told.current.onOpen();
      } else {
        setOpenSince(null);
        put({ ...current, sent: null });
      }
    });
    return () => { left = true; };
  }, [flight, put, settle]);

  const before = useRef<{ key: string; shown: boolean } | null>(null);
  const observe = useCallback<ObserveWorkers>((listed, askedAt) => {
    const { step: current, flight: waiting, openSince: since } = latest.current;
    const workerId = current?.kind === "form" ? current.sent?.input.workerId : current?.workerId;
    const worker = listed.find(entry => entry.workerId === workerId);
    if (!current || !worker) return;
    if (current.kind === "setup") {
      // The first list that names a new worker tells whether its machine is new too; later contacts would not.
      const reason = setupOnceListed(worker, current.reason);
      if (reason !== current.reason) put({ ...current, reason });
      return;
    }
    // The list shows what the lost answer would have said.
    const { sent } = current;
    if (sent === null || waiting !== null || since === null || askedAt < since) return;
    if (before.current?.key === sent.key && before.current.shown) return;
    if (showsRegistered(listed, sent.input)) settle(sent, setupOnceListed(worker, sent.reason));
  }, [put, settle]);

  const start = useCallback((next: Step | null) => { setFailure(null); setOpenSince(null); put(next); }, [put]);
  return {
    step, began, sending: flight !== null, open: openSince !== null && form !== null && form.sent !== null, failure, observe,
    edit: useCallback((editing, draft) => { setFailure(null); setOpenSince(null); setStep({ kind: "form", editing, draft, sent: null, refusal: null }); }, []),
    change: useCallback(draft => { if (form !== null) { setFailure(null); put({ ...form, draft }); } }, [form, put]),
    send: useCallback((input, reason) => {
      if (form === null || flight !== null) return;
      const next: SentRegistration = { key: randomKey(), input, reason };
      // What the list showed all along proves nothing of this request.
      before.current = { key: next.key, shown: showsRegistered(workers, input) };
      launch(form, next, false);
    }, [flight, form, launch, workers]),
    repeat: useCallback(() => { if (form?.sent && flight === null) launch(form, form.sent, true); }, [flight, form, launch]),
    // A machine that has reported has everything; its page says so, and no later contact changes what the page shows.
    showSetup: useCallback(({ workerId, lastContactAt }) => { setBegan(0); start({ kind: "setup", workerId, reason: lastContactAt === null ? "first" : null }); }, [start]),
    close: useCallback(() => start(null), [start]),
  };
}
