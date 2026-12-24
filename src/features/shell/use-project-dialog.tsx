"use client";

import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";

import type { KnowledgeBinding } from "@/features/dashboard/use-dashboard";
import { ProjectManagementDialog } from "@/features/projects/project-management-dialog";
import type { ProjectId } from "@/features/projects/project-reads-client";

/**
 * One opening of project management. `sequence` grows with every opening and keys the dialog, so each one starts from
 * its own target without a draft of an earlier one.
 */
interface ProjectDialogState {
  sequence: number;
  open: boolean;
  action: ProjectDialogAction;
  registrationId: string | null;
  /**
   * The registration's parent in the registry read behind its card, or null when that read showed it parentless or did
   * not show it. The dialog reads this project again and confirms only what that read shows; without a parent it
   * locates the registration in its own list.
   */
  projectId: ProjectId | null;
  /** The control that asked and takes focus back, if it can. */
  trigger: HTMLElement | null;
}
export type ProjectDialogAction = "create" | "manage" | "detach";
export type OpenProjectDialog = (action: ProjectDialogAction, options?: { registrationId?: string; projectId?: ProjectId | null; trigger?: HTMLElement | null }) => void;

const visible = (element: HTMLElement | null | undefined): element is HTMLElement => Boolean(element?.isConnected && element.getClientRects().length > 0);
const focusFirst = (targets: readonly RefObject<HTMLElement | null>[]) => targets.map(({ current }) => current).find(visible)?.focus();

/**
 * The one project management dialog of a session. It reads the registry itself on opening and reports a change it made,
 * which re-reads the workspace. `fallbacks` take focus when the control that asked is gone, in their order.
 */
export function useProjectDialog({ knowledge, offered, projects, onChanged, fallbacks }: {
  knowledge: KnowledgeBinding | null;
  /**
   * Whether an opening is possible: after the session's registry list succeeded, even when it released no registration.
   * An opened dialog stays while the session does, so a later failed refresh of the list does not discard its draft.
   */
  offered: boolean;
  /** The listed registrations: a change of them may remove the control that took focus back. */
  projects: unknown;
  onChanged: () => void;
  fallbacks: readonly RefObject<HTMLElement | null>[];
}): { dialog: ReactNode; open: OpenProjectDialog; forgetFocus: () => void } {
  const [state, setState] = useState<ProjectDialogState | null>(null);
  /** The control that took focus back and may leave with the change the dialog reported. Cleared when focus moves on. */
  const returned = useRef<HTMLElement | null>(null);
  const latestFallbacks = useRef(fallbacks);
  useEffect(() => { latestFallbacks.current = fallbacks; }, [fallbacks]);

  const returnFocus = (trigger: HTMLElement | null) => {
    if (!visible(trigger)) { focusFirst(latestFallbacks.current); return; }
    trigger.focus();
    returned.current = trigger;
    const moved = (event: FocusEvent) => {
      if (event.relatedTarget === null) return;
      trigger.removeEventListener("focusout", moved);
      if (returned.current === trigger) returned.current = null;
    };
    trigger.addEventListener("focusout", moved);
  };
  // Focus the user already moved elsewhere stays.
  useEffect(() => {
    const trigger = returned.current;
    if (!trigger || trigger.isConnected) return;
    returned.current = null;
    if (document.activeElement && document.activeElement !== document.body) return;
    focusFirst(latestFallbacks.current);
  }, [projects]);

  const forgetFocus = useCallback(() => { returned.current = null; }, []);
  const open = useCallback<OpenProjectDialog>((action, { registrationId, projectId, trigger } = {}) => {
    if (!offered) return;
    returned.current = null;
    setState(current => ({
      sequence: (current?.sequence ?? 0) + 1, open: true, action, registrationId: registrationId ?? null, projectId: projectId ?? null, trigger: trigger ?? null,
    }));
  }, [offered]);

  return {
    open, forgetFocus,
    dialog: knowledge && state && (
      <ProjectManagementDialog
        key={state.sequence}
        open={state.open}
        // Late callbacks of an earlier opening change nothing.
        onOpenChange={next => setState(current => (current?.sequence === state.sequence ? { ...current, open: next } : current))}
        credential={knowledge.credential}
        coordination={knowledge.coordination}
        onSessionLost={knowledge.onSessionLost}
        onChanged={onChanged}
        returnFocus={() => returnFocus(state.trigger)}
        initialAction={state.action}
        {...(state.registrationId === null ? {} : { initialRegistrationId: state.registrationId })}
        {...(state.projectId === null ? {} : { initialProjectId: state.projectId })}
      />
    ),
  };
}
