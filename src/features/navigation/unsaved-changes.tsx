"use client";

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";

import { ConfirmDialog } from "@/features/projects/confirm-dialog";
import { useI18n } from "@/i18n/provider";

interface LeaveGuard {
  /** Registers changes that leaving would lose; `discard` drops them. Returns what ends the registration. */
  hold: (discard: () => void) => () => void;
  held: () => boolean;
  /** Runs `proceed` now, or after the user agreed to lose the unsaved changes. */
  leave: (proceed: () => void) => void;
}

const UnsavedChanges = createContext<LeaveGuard>({ hold: () => () => {}, held: () => false, leave: proceed => proceed() });

/** The one question before unsaved changes are lost, for the shell: it asks before another view, project or session. */
export function useLeaveGuard(): { guard: LeaveGuard; dialog: ReactNode } {
  const { t } = useI18n();
  const holders = useRef(new Set<() => void>());
  const [proceed, setProceed] = useState<(() => void) | null>(null);
  const returnTo = useRef<HTMLElement | null>(null);
  const held = useCallback(() => holders.current.size > 0, []);
  const guard = useMemo<LeaveGuard>(() => ({
    hold(discard) {
      holders.current.add(discard);
      return () => { holders.current.delete(discard); };
    },
    held,
    leave(next) {
      if (!held()) { next(); return; }
      returnTo.current = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      setProceed(() => next);
    },
  }), [held]);
  const discard = () => {
    const next = proceed;
    returnTo.current = null;
    const all = [...holders.current];
    holders.current.clear();
    for (const drop of all) drop();
    setProceed(null);
    next?.();
  };
  return {
    guard,
    dialog: (
      <ConfirmDialog open={proceed !== null} onOpenChange={open => { if (!open) setProceed(null); }}
        title={t("shell.unsaved.title")} description={t("shell.unsaved.description")} confirmLabel={t("shell.unsaved.discard")} onConfirm={discard}
        onCloseAutoFocus={event => { event.preventDefault(); if (returnTo.current?.isConnected) returnTo.current.focus(); }} />
    ),
  };
}

export const UnsavedChangesProvider = UnsavedChanges.Provider;

/** Runs what it is given now, or after the user agreed to lose the unsaved changes on the page. */
export const useLeave = () => useContext(UnsavedChanges).leave;

/** Asks before the user loses a draft of the calling component; `discard` closes it. */
export function useUnsavedChanges(unsaved: boolean, discard: () => void): void {
  const { hold } = useContext(UnsavedChanges);
  const latest = useRef(discard);
  useEffect(() => { latest.current = discard; }, [discard]);
  useEffect(() => {
    if (!unsaved) return;
    const release = hold(() => latest.current());
    const warn = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", warn);
    return () => { release(); window.removeEventListener("beforeunload", warn); };
  }, [hold, unsaved]);
}
