"use client";

import { useCallback, useEffect, useMemo, useRef } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { IntentKeys } from "@/features/projects/project-management-model";
import type { ProjectReadCredential } from "@/features/projects/project-reads-client";
import {
  failureEndsSession, failureMessage, failureNeedsRefresh, operateRegistration, reserveRegistration, ActionUnavailable,
  type ReserveAction, type RuntimeAction,
} from "@/features/projects/registration-actions";
import { viewOf, type RegistrationView, type RegistrationViews } from "@/features/projects/registry-claims";
import { useI18n } from "@/i18n/provider";

/**
 * What a card, a worktree row or an account registration needs to act on one registration: the registry's view
 * of its claim and the two ways to write. Both reject with the user's localized, fixed text and resolve once the
 * controller's receipt was checked; the success notice and the registry's re-read happen here.
 */
export interface RegistrationControls {
  view: RegistrationView;
  /** The session can send (its credential and the tab's coordination handle exist). */
  ready: boolean;
  reserve: (action: ReserveAction, worktreePath: string) => Promise<void>;
  operate: (action: RuntimeAction, worktreePath: string) => Promise<void>;
}

export interface RegistrationActionsOptions {
  credential: ProjectReadCredential | null;
  tab: TabCoordination | null;
  /** The registry's views of the registrations shown; read at the moment an action is sent. */
  views: RegistrationViews;
  /** Shows a success notice. */
  notify: (message: string) => void;
  /** The registry changed (or may have): read it again. */
  onChanged: () => void;
  /** The login is gone. */
  onSessionLost: () => void;
}

export function useRegistrationActions({ credential, tab, views, notify, onChanged, onSessionLost }: RegistrationActionsOptions) {
  const { t } = useI18n();
  // One key per user intent, kept for as long as the session: a held key reaches an identical retry.
  const keys = useMemo(() => new IntentKeys(), [credential, tab]);
  const latest = useRef({ views, notify, onChanged, onSessionLost });
  useEffect(() => { latest.current = { views, notify, onChanged, onSessionLost }; }, [views, notify, onChanged, onSessionLost]);

  const run = useCallback(async (send: () => Promise<void>, success: string) => {
    try {
      await send();
    } catch (error) {
      if (failureEndsSession(error)) latest.current.onSessionLost();
      // An unsent action (the registry changed under the dialog) and an unconfirmed one both read the registry again.
      else if (failureNeedsRefresh(error) || error instanceof ActionUnavailable) latest.current.onChanged();
      throw new Error(failureMessage(error, t) ?? t("account.sessionLost"));
    }
    latest.current.notify(success);
    latest.current.onChanged();
  }, [t]);

  /** Controls for one registration, bound to the registry's view as it is when an action is sent. */
  return useCallback((registrationId: string, name: string): RegistrationControls => {
    const session = credential && tab ? { credential, tab } : null;
    const current = () => viewOf(latest.current.views, registrationId);
    const unavailable = () => { throw new Error(t("dashboard.sessionPending")); };
    return {
      view: viewOf(views, registrationId),
      ready: session !== null,
      reserve: async (action, worktreePath) => {
        if (!session) return unavailable();
        const success = action === "acquire" ? t("project.reserved", { name }) : action === "renew" ? t("registration.renewed", { name }) : t("project.released", { name });
        await run(() => reserveRegistration(session, keys, current(), action, worktreePath), success);
      },
      operate: async (action, worktreePath) => {
        if (!session) return unavailable();
        const success = t("project.operationDone", { name, operation: t(`operation.${action}`) });
        await run(() => operateRegistration(session, keys, current(), action, worktreePath), success);
      },
    };
  }, [credential, tab, views, keys, run, t]);
}
