"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";

import type { TabCoordination } from "@/features/coordination/tab-coordination";
import { IntentKeys } from "@/features/projects/project-management-model";
import type { ClaimedRegistrationStatus, ProjectReadCredential } from "@/features/projects/project-reads-client";
import {
  failureEndsSession, failureMessage, failureNeedsRefresh, operateRegistration, reserveRegistration, ActionUnavailable,
  type ReserveAction, type RuntimeAction,
} from "@/features/projects/registration-actions";
import { applyDetail, claimDetailOf, viewOf, type ClaimDetail, type RegistrationView, type RegistrationViews } from "@/features/projects/registry-claims";
import { useI18n } from "@/i18n/provider";

/**
 * What a card, a worktree row or an account registration needs to act on one registration: the registry's view of
 * its claim and the ways to read more of it and to write. The writes reject with the user's localized, fixed text and
 * resolve once the controller's receipt was checked; the success notice and the registry's re-read happen here.
 */
export interface RegistrationControls {
  view: RegistrationView;
  /** The session can send (its credential and the tab's coordination handle exist). */
  ready: boolean;
  /** Reads the claim's detail (own claim, force target, holder) when the registry's list does not carry it. Never rejects. */
  load: () => Promise<void>;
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
  /**
   * Reads the detail entry of one registration on demand, or resolves null when it has none to read (a registration
   * of no project carries its claim fields in the list). Nothing is read ahead: a claim's ID is fetched when an
   * action or a display needs it.
   */
  resolveDetail?: (registrationId: string, signal?: AbortSignal) => Promise<ClaimedRegistrationStatus | null>;
}

export interface RegistrationActions {
  controlsFor: (registrationId: string, name: string) => RegistrationControls;
  /**
   * Renews the registration's own claim without a notice, for the renewal that follows the user's work. Rejects with
   * the failure itself (never the localized text), so the caller can tell whether the renewal can still succeed.
   */
  renewOwn: (registrationId: string) => Promise<void>;
}

const NO_DETAILS: ReadonlyMap<string, ClaimDetail> = new Map();

export function useRegistrationActions({ credential, tab, views, notify, onChanged, onSessionLost, resolveDetail }: RegistrationActionsOptions): RegistrationActions {
  const { t } = useI18n();
  // One key per user intent, kept for as long as the session: a held key reaches an identical retry.
  const session = useMemo(() => (credential && tab ? { credential, tab, keys: new IntentKeys() } : null), [credential, tab]);
  // What was read about claims on demand, by registration: state for what is shown, a mirror for the actions that read it right after.
  // They belong to the session that read them: a new session or tab starts with none.
  const [kept, setKept] = useState<{ owner: unknown; details: ReadonlyMap<string, ClaimDetail> }>({ owner: null, details: NO_DETAILS });
  const shown = kept.owner === session ? kept.details : NO_DETAILS;
  const details = useRef<ReadonlyMap<string, ClaimDetail>>(NO_DETAILS);
  const keep = useCallback((registrationId: string, detail: ClaimDetail | null) => {
    const next = new Map(details.current);
    if (detail === null) next.delete(registrationId); else next.set(registrationId, detail);
    details.current = next;
    setKept({ owner: session, details: next });
  }, [session]);
  const latest = useRef({ views, notify, onChanged, onSessionLost, resolveDetail });
  useEffect(() => { latest.current = { views, notify, onChanged, onSessionLost, resolveDetail }; }, [views, notify, onChanged, onSessionLost, resolveDetail]);
  useEffect(() => { details.current = kept.owner === session ? kept.details : NO_DETAILS; }, [kept, session]);

  const viewNow = useCallback((registrationId: string) => applyDetail(viewOf(latest.current.views, registrationId), details.current.get(registrationId)), []);

  /** Reads the detail of one registration now and keeps it, when the registry can give one. */
  const read = useCallback(async (registrationId: string) => {
    const resolve = latest.current.resolveDetail;
    if (!resolve) return;
    const detail = await resolve(registrationId);
    if (detail === null) return;
    keep(registrationId, claimDetailOf(detail));
  }, [keep]);

  /** The view an action needs: with the claim ID it names, read on demand when the list did not carry it. */
  const viewFor = useCallback(async (registrationId: string, action: ReserveAction | RuntimeAction): Promise<RegistrationView> => {
    let view = viewNow(registrationId);
    const needsOwn = (action === "renew" || action === "release") && view.relation === "own" && view.own === null;
    const needsForce = action === "force-release" && view.relation === "other" && view.forceClaimId === null;
    if (needsOwn || needsForce) {
      await read(registrationId);
      view = viewNow(registrationId);
    }
    return view;
  }, [read, viewNow]);

  /** The registration's claim changed by what was just done: what was read about it is stale. */
  const forget = useCallback((registrationId: string) => { if (details.current.has(registrationId)) keep(registrationId, null); }, [keep]);

  const run = useCallback(async (registrationId: string, send: () => Promise<void>, success: string) => {
    try {
      await send();
    } catch (error) {
      forget(registrationId);
      if (failureEndsSession(error)) latest.current.onSessionLost();
      // An unsent action (the registry changed under the dialog) and an unconfirmed one both read the registry again.
      else if (failureNeedsRefresh(error) || error instanceof ActionUnavailable) latest.current.onChanged();
      throw new Error(failureMessage(error, t) ?? t("account.sessionLost"));
    }
    forget(registrationId);
    latest.current.notify(success);
    latest.current.onChanged();
  }, [forget, t]);

  const renewOwn = useCallback(async (registrationId: string) => {
    if (!session) throw new ActionUnavailable("claim_unknown");
    try {
      const view = await viewFor(registrationId, "renew");
      const result = await reserveRegistration(session, session.keys, view, "renew", "");
      // The registry's expiry is out of date from now on; keep the new one for this page.
      if ("expiresAt" in result && view.own) {
        keep(registrationId, {
          relation: "own", own: { ...view.own, expiresAt: result.expiresAt }, forceClaimId: null, holderKind: view.holderKind, claimWorktreePath: view.claimWorktreePath,
        });
      }
    } catch (error) {
      if (failureEndsSession(error)) latest.current.onSessionLost();
      else if (failureNeedsRefresh(error) || error instanceof ActionUnavailable) latest.current.onChanged();
      throw error;
    }
  }, [keep, session, viewFor]);

  /** Controls for one registration, bound to the registry's view as it is when an action is sent. */
  const controlsFor = useCallback((registrationId: string, name: string): RegistrationControls => {
    const unavailable = () => { throw new Error(t("dashboard.sessionPending")); };
    return {
      view: applyDetail(viewOf(views, registrationId), shown.get(registrationId)),
      ready: session !== null,
      load: async () => { try { await read(registrationId); } catch { /* the display only misses what was not read; an action reads again and reports */ } },
      reserve: async (action, worktreePath) => {
        if (!session) return unavailable();
        const success = action === "acquire" ? t("project.reserved", { name }) : action === "renew" ? t("registration.renewed", { name }) : t("project.released", { name });
        await run(registrationId, async () => { await reserveRegistration(session, session.keys, await viewFor(registrationId, action), action, worktreePath); }, success);
      },
      operate: async (action, worktreePath) => {
        if (!session) return unavailable();
        const success = action === "force-stop" ? t("registration.forceStopped", { name }) : t("project.operationDone", { name, operation: t(`operation.${action}`) });
        await run(registrationId, () => operateRegistration(session, session.keys, viewNow(registrationId), action, worktreePath), success);
      },
    };
  }, [read, run, session, shown, t, views, viewFor, viewNow]);

  return { controlsFor, renewOwn };
}
