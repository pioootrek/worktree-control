"use client";

import { useCallback, useEffect, useState } from "react";

import type { WorktreeTarget } from "@/features/projects/worktree-action-host";

const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="select-content"]';

/** Reads a row's key (`rowKey` in `worktree-row.tsx`). */
function targetOf(key: string | undefined): WorktreeTarget | null {
  if (key === undefined) return null;
  const [registrationId, path] = JSON.parse(key) as [string, string];
  return { registrationId, path };
}

/**
 * The worktree whose row has focus, or the one chosen in the palette. A dialog or menu opened from a
 * row does not end it, and a choice holds until a row takes focus or another choice is made.
 */
export function usePointedWorktree(): [WorktreeTarget | null, (target: WorktreeTarget | null) => void] {
  const [pointed, setPointed] = useState<{ target: WorktreeTarget; chosen: boolean } | null>(null);
  useEffect(() => {
    const follow = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement) || target.closest(OVERLAYS)) return;
      const row = targetOf(target.closest<HTMLElement>("[data-worktree-row]")?.dataset.worktreeRow);
      setPointed(current => {
        if (!row) return current?.chosen ? current : null;
        const same = current?.target.registrationId === row.registrationId && current.target.path === row.path;
        return same ? current : { target: row, chosen: false };
      });
    };
    document.addEventListener("focusin", follow);
    return () => document.removeEventListener("focusin", follow);
  }, []);
  const choose = useCallback((target: WorktreeTarget | null) => setPointed(target && { target, chosen: true }), []);
  return [pointed?.target ?? null, choose];
}
