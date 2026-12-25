"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ConfirmDialog } from "@/features/projects/confirm-dialog";
import { useI18n } from "@/i18n/provider";

/** What the dialog asks instead of its own words, when more than a draft is at stake. */
export interface LeaveQuestion { title: string; description: string; confirmLabel: string }

/** A registered draft: `discard` drops it. */
interface Holder { discard: () => void; question: () => LeaveQuestion | null }

interface LeaveGuard {
  /** Registers changes that leaving would lose. Returns what ends the registration. */
  hold: (holder: Holder) => () => void;
  held: () => boolean;
  /** Runs `proceed` now, or after the user agreed to lose the unsaved changes. */
  leave: (proceed: () => void) => void;
}

const UnsavedChanges = createContext<LeaveGuard>({ hold: () => () => {}, held: () => false, leave: proceed => proceed() });

/** The one question before unsaved changes are lost, for the shell: it asks before another view, project or session. */
export function useLeaveGuard(): { guard: LeaveGuard; dialog: ReactNode } {
  const { t } = useI18n();
  const holders = useRef(new Set<Holder>());
  const [proceed, setProceed] = useState<(() => void) | null>(null);
  /** Stays while the dialog closes, so that its words do not change under the user. */
  const [question, setQuestion] = useState<LeaveQuestion | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const held = useCallback(() => holders.current.size > 0, []);
  const guard = useMemo<LeaveGuard>(() => ({
    hold(holder) {
      holders.current.add(holder);
      return () => { holders.current.delete(holder); };
    },
    held,
    leave(next) {
      if (!held()) { next(); return; }
      returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setQuestion([...holders.current].map(holder => holder.question()).find(asked => asked !== null) ?? null);
      setProceed(() => next);
    },
  }), [held]);
  const discard = () => {
    const next = proceed;
    returnTo.current = null;
    const all = [...holders.current];
    holders.current.clear();
    for (const holder of all) holder.discard();
    setProceed(null);
    next?.();
  };
  return {
    guard,
    dialog: (
      <ConfirmDialog open={proceed !== null} onOpenChange={open => { if (!open) setProceed(null); }}
        title={question?.title ?? t("shell.unsaved.title")} description={question?.description ?? t("shell.unsaved.description")} confirmLabel={question?.confirmLabel ?? t("shell.unsaved.discard")} onConfirm={discard}
        onCloseAutoFocus={event => { event.preventDefault(); if (returnTo.current?.isConnected) returnTo.current.focus(); }} />
    ),
  };
}

export const UnsavedChangesProvider = UnsavedChanges.Provider;

/** Runs what it is given now, or after the user agreed to lose the unsaved changes on the page. */
export const useLeave = () => useContext(UnsavedChanges).leave;

/** Asks before the user loses a draft of the calling component; `discard` closes it, `question` replaces the dialog's words. */
export function useUnsavedChanges(unsaved: boolean, discard: () => void, question: LeaveQuestion | null = null): void {
  const { hold } = useContext(UnsavedChanges);
  const latest = useRef({ discard, question });
  useEffect(() => { latest.current = { discard, question }; }, [discard, question]);
  useEffect(() => {
    if (!unsaved) return;
    const release = hold({ discard: () => latest.current.discard(), question: () => latest.current.question });
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => { release(); window.removeEventListener("beforeunload", warn); };
  }, [hold, unsaved]);
}
