"use client";

import { useCallback, useEffect, useState } from "react";

import type { WorktreeTarget } from "@/features/projects/worktree-action-host";

const OVERLAYS = '[role="dialog"], [role="alertdialog"], [role="menu"], [data-slot="select-content"]';

/**
 * The worktree whose row has focus, or the one chosen in the palette. A row says which tree it shows with
 * `data-registration-id` and `data-worktree-path`. A dialog or menu opened from a row does not end it, and a choice
 * holds until a row takes focus or another choice is made.
 */
export function usePointedWorktree(): [WorktreeTarget | null, (target: WorktreeTarget | null) => void] {
  const [pointed, setPointed] = useState<{ target: WorktreeTarget; chosen: boolean } | null>(null);
  useEffect(() => {
    const follow = ({ target }: FocusEvent) => {
      if (!(target instanceof HTMLElement) || target.closest(OVERLAYS)) return;
      const { registrationId, worktreePath } = target.closest<HTMLElement>("[data-worktree-row]")?.dataset ?? {};
      setPointed(current => {
        if (!registrationId || !worktreePath) return current?.chosen ? current : null;
        const same = current?.target.registrationId === registrationId && current.target.path === worktreePath;
        return same ? current : { target: { registrationId, path: worktreePath }, chosen: false };
      });
    };
    document.addEventListener("focusin", follow);
    return () => document.removeEventListener("focusin", follow);
  }, []);
  const choose = useCallback((target: WorktreeTarget | null) => setPointed(target && { target, chosen: true }), []);
  return [pointed?.target ?? null, choose];
}
